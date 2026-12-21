/**
 * PAN-6944 planning-home: a spanning issue plans and finalizes in its pinned
 * home, and the planner sees the ordered ready member keys. Ordinary issues
 * get no member section.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  workspace?: { type?: string; default_branch?: string; repos?: Array<{ name: string; path: string }> };
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  const byPrefix = (prefix: string) => Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix.toUpperCase());
  return {
    ...actual,
    getIssuePrefix: (config: Project) => config.issue_prefix,
    getProjectSync: (key: string) => registry.projects[key] ?? null,
    findProjectByPath: (path: string) => Object.values(registry.projects)
      .filter((config) => path === config.path || path.startsWith(`${config.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0] ?? null,
    findProjectByTeam: (prefix: string) => byPrefix(prefix)?.[1] ?? null,
    listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
    resolveProjectFromIssueSync: (issueId: string) => {
      const entry = byPrefix(issueId.split('-')[0]!);
      return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
    },
  };
});

const { buildPlanningPrompt } = await import('../../../../src/lib/planning/spawn-planning-session.js');
const { promotePlanning, readPrdDraftText, resolveFinalizeHome } = await import('../../../../src/cli/commands/plan-finalize.js');
const { issueMembersPath } = await import('../../../../src/lib/workspace-manager/issue-members.js');
const { resolvePlanHome } = await import('../../../../src/lib/pan-dir/paths.js');

let odb: OverdeckTestDb;
let root: string;
let homeWs: string;

function writeMembers(issue: string, home: string, members: Array<{ key: string; state?: 'ready' | 'preparing' }>): void {
  mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath(issue), JSON.stringify({
    version: 1,
    issue,
    home,
    members: members.map(({ key, state = 'ready' }) => ({
      key,
      repository: `github:acme/${key}`,
      defaultBranch: key === 'service' ? 'development' : 'main',
      ...(state === 'ready' ? { baseSha: 'b'.repeat(40) } : {}),
      targetBranch: key === 'service' ? 'development' : 'main',
      state,
    })),
  }));
}

function writeDraft(dir: string, issue: string, text: string): void {
  mkdirSync(join(dir, '.pan', 'drafts'), { recursive: true });
  writeFileSync(join(dir, '.pan', 'drafts', `${issue.toLowerCase()}.md`), text);
}

const issue = (identifier: string) => ({
  id: identifier,
  identifier,
  title: 'Enable the helper',
  description: 'Use the new helper.',
  url: `https://example.test/${identifier}`,
  source: 'github' as const,
});

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = join(odb.home, 'projects');
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
    umbrella: {
      name: 'umbrella',
      path: join(root, 'umbrella'),
      issue_prefix: 'UMB',
      workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
    },
  };
  for (const key of Object.keys(registry.projects)) mkdirSync(join(root, key), { recursive: true });
  homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  mkdirSync(homeWs, { recursive: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  teardownOverdeckTestDb(odb);
});

describe('planning prompt member section', () => {
  it('lists service then deploy as the allowed repo keys with their worktrees (ac1)', async () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    const prompt = await buildPlanningPrompt(issue('SVC-42'), homeWs, 'test-model');

    expect(prompt).toContain('## Member projects');
    expect(prompt).toContain('`plan.memberProjects` to exactly these keys, in this order: `service`, `deploy`.');
    expect(prompt).toContain('Split work touching two repos into two items joined by a `blocks` edge.');
    expect(prompt).toContain('must set `repo` to one of these keys');
    expect(prompt).toContain(`| \`service\` (home) | \`${homeWs}\` | \`feature/svc-42\` |`);
    expect(prompt).toContain(`| \`deploy\` | \`${join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42')}\` | \`feature/svc-42\` |`);
    expect(prompt.indexOf('`service` (home)')).toBeLessThan(prompt.indexOf('| `deploy` |'));
    expect(prompt).not.toContain('Project Structure (Polyrepo)');
  });

  it('leaves out a member that is still preparing', async () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy', state: 'preparing' }]);
    const prompt = await buildPlanningPrompt(issue('SVC-42'), homeWs, 'test-model');

    expect(prompt).toContain('in this order: `service`.');
    expect(prompt).not.toContain('| `deploy` |');
  });

  it('names the pinned home even while the home entry is preparing', async () => {
    writeMembers('SVC-42', 'service', [{ key: 'service', state: 'preparing' }, { key: 'deploy' }]);
    const prompt = await buildPlanningPrompt(issue('SVC-42'), homeWs, 'test-model');

    expect(prompt).toContain('Its home is `service`');
    expect(prompt).toContain('in this order: `deploy`.');
  });

  it('points the PRD reference at the home workspace draft', async () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    writeDraft(homeWs, 'SVC-42', '# SVC-42\n');
    const prompt = await buildPlanningPrompt(issue('SVC-42'), homeWs, 'test-model');

    expect(prompt).toContain(`- **PRD draft:** ${join(homeWs, '.pan', 'drafts', 'svc-42.md')}`);
  });

  it('gives an ordinary issue no member section (ac3)', async () => {
    const prompt = await buildPlanningPrompt(issue('DEP-3'), join(root, 'deploy', 'workspaces', 'feature-dep-3'), 'test-model');

    expect(prompt).not.toContain('Member projects');
    expect(prompt).not.toContain('plan.memberProjects');
  });

  it('keeps the umbrella polyrepo section for a wrapper project', async () => {
    const prompt = await buildPlanningPrompt(issue('UMB-1'), join(root, 'umbrella', 'workspaces', 'feature-umb-1'), 'test-model');

    expect(prompt).toContain('## Project Structure (Polyrepo)');
    expect(prompt).not.toContain('Member projects');
  });
});

describe('finalize in the home plan home', () => {
  it('reads service/.pan/drafts/svc-42.md, never the deploy draft (ac2)', () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    writeDraft(join(root, 'deploy'), 'SVC-42', 'DEPLOY DRAFT');
    expect(readPrdDraftText(homeWs, 'SVC-42')).toBeUndefined();

    writeDraft(join(root, 'service'), 'SVC-42', 'SERVICE PRIMARY DRAFT');
    expect(readPrdDraftText(homeWs, 'SVC-42')).toBe('SERVICE PRIMARY DRAFT');

    writeDraft(homeWs, 'SVC-42', 'SERVICE WORKSPACE DRAFT');
    expect(readPrdDraftText(homeWs, 'SVC-42')).toBe('SERVICE WORKSPACE DRAFT');
  });

  it('promotes into the service plan home and refuses a member workspace (ac2)', () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    const home = resolveFinalizeHome(homeWs, 'SVC-42');
    expect(home).toEqual({ workspacePath: homeWs, projectRoot: join(root, 'service') });
    expect(resolvePlanHome(home!.workspacePath)).toBe(homeWs);
    expect(resolvePlanHome(join(root, 'deploy'))).toBe(join(root, 'deploy'));

    const memberWs = join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
    expect(() => resolveFinalizeHome(memberWs, 'SVC-42')).toThrow(/finalizes in its home workspace/);
    expect(resolveFinalizeHome(join(root, 'deploy', 'workspaces', 'feature-dep-3'), 'DEP-3')).toBeNull();
  });

  it('accepts the home workspace when the registered project path is a symlink', () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    const linked = join(odb.home, 'linked-service');
    symlinkSync(join(root, 'service'), linked);
    registry.projects.service!.path = linked;

    expect(resolveFinalizeHome(homeWs, 'SVC-42')).toEqual({
      workspacePath: join(linked, 'workspaces', 'feature-svc-42'),
      projectRoot: linked,
    });
  });

  it('asks the dashboard to promote the spanning issue once', async () => {
    writeMembers('SVC-42', 'service', [{ key: 'service' }, { key: 'deploy' }]);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: 'ok' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await promotePlanning('SVC-42');

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/issues\/SVC-42\/complete-planning$/);
  });

  it('refuses promotion before any request when the pinned home no longer resolves', async () => {
    writeMembers('SVC-42', 'deploy', [{ key: 'deploy' }, { key: 'service' }]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await promotePlanning('SVC-42');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/pinned to deploy/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
