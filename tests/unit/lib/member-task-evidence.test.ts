/**
 * PAN-6944: `pan task claim` and `pan task done` for an issue that spans
 * registered projects. Each task id's `Item:` evidence must be a pushed commit
 * in the worktree of the repo its item names, and a batch with one bad id
 * writes nothing. Real git repos, each with its own bare remote.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';
import type { XBriefDocument, XBriefItem } from '../../../src/lib/xbrief/types.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));
const plan = vi.hoisted(() => ({ doc: null as unknown }));

vi.mock('../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../../src/lib/xbrief/io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/xbrief/io.js')>()),
  readWorkspacePlanSync: () => plan.doc,
}));
vi.mock('../../../src/lib/overdeck/plan-artifact-commit.js', () => ({
  commitPlanArtifacts: async () => ({ committed: true, sha: 'abc' }),
  planArtifactCommitMessage: (id: string) => `chore(workspace): plan artifacts for ${id}`,
}));

const { runTaskClaim, runTaskDone, issueRepoRoots } = await import('../../../src/cli/commands/task.js');
const { readContinueState } = await import('../../../src/lib/xbrief/continue-state.js');
const { checkClaim, sharedPathsBetween } = await import('../../../src/lib/xbrief/claim-check.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'SVC-42';
const BRANCH = 'feature/svc-42';

let odb: OverdeckTestDb;
let root: string;
let homeWs: string;
let deployWs: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * A checkout on `branch`, seeded and pushed to its own bare remote. PAN-6987:
 * seeds and pushes `main` first, then branches off, so `origin/main` exists as
 * the base ref the issue branch's own commits are searched beyond.
 */
function makeRepo(dir: string, branch: string): void {
  mkdirSync(dir, { recursive: true });
  const remote = `${dir}.remote.git`;
  git(root, 'init', '--bare', '-q', remote);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@overdeck.local');
  git(dir, 'config', 'user.name', 'Overdeck Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(join(dir, 'README.md'), 'seed\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'chore: seed');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'switch', '-q', '-c', branch);
  git(dir, 'push', '-q', '-u', 'origin', branch);
}

/** Commit a change carrying one `Item:` line per id; push unless told not to. */
function commitItems(dir: string, ids: string[], push = true): void {
  writeFileSync(join(dir, `${ids[0]}.txt`), `${ids.join(',')}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `feat(cli): ${ids[0]}\n\n${ids.map((id) => `Item: ${id}`).join('\n')}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`);
  if (push) git(dir, 'push', '-q');
}

function item(id: string, repo: string | undefined, files: string[], children: string[] = []): XBriefItem {
  return {
    id,
    title: id,
    status: 'pending',
    ...(repo ? { repo } : {}),
    metadata: { files_scope: files },
    ...(children.length ? { items: children.map((child) => ({ id: child, title: child, status: 'pending' as const })) } : {}),
  } as XBriefItem;
}

function spanningDoc(): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-20T00:00:00Z' },
    plan: {
      id: ISSUE,
      title: 'Ship staging',
      status: 'approved',
      memberProjects: ['service', 'deploy'],
      items: [
        item('enable', 'deploy', ['src/index.ts'], ['enable.ac1']),
        item('docs', 'service', ['src/index.ts']),
      ],
      edges: [],
    },
  } as XBriefDocument;
}

function statuses(): Record<string, string | undefined> {
  const items = readContinueState(homeWs, ISSUE)?.items ?? {};
  return Object.fromEntries(Object.entries(items).map(([id, state]) => [id, state.status]));
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  odb = setupOverdeckTestDb();
  root = join(odb.home, 'projects');
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service' },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  for (const key of Object.keys(registry.projects)) mkdirSync(join(root, key), { recursive: true });
  homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  deployWs = join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
  makeRepo(homeWs, BRANCH);
  makeRepo(deployWs, BRANCH);
  mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath(ISSUE), JSON.stringify({
    version: 1,
    issue: ISSUE,
    home: 'service',
    members: ['service', 'deploy'].map((key) => ({
      key,
      repository: `github:acme/${key}`,
      defaultBranch: 'main',
      baseSha: 'b'.repeat(40),
      targetBranch: 'main',
      state: 'ready',
    })),
  }));
  plan.doc = spanningDoc();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  vi.restoreAllMocks();
});

describe('member task evidence', () => {
  it('completes an item whose trailer commit is pushed in its assigned repo', async () => {
    commitItems(deployWs, ['enable', 'enable.ac1']);

    await runTaskDone(ISSUE, ['enable', 'enable.ac1'], {});

    expect(statuses()).toEqual({ enable: 'completed', 'enable.ac1': 'completed' });
  });

  it('uses the selected repo for evidence', async () => {
    commitItems(homeWs, ['enable']);

    await expect(runTaskDone(ISSUE, ['enable'], {})).rejects.toThrow(/enable is not done yet: no commit in .*\.members\/deploy\/feature-svc-42 carries the trailer "Item: enable"/);
    expect(statuses()).toEqual({});

    commitItems(deployWs, ['enable'], false);
    await expect(runTaskDone(ISSUE, ['enable'], {})).rejects.toThrow(/ahead of its upstream/);
    expect(statuses()).toEqual({});
  });

  it('rejects the whole batch when one id lacks its trailer', async () => {
    commitItems(homeWs, ['docs']);

    await expect(runTaskDone(ISSUE, ['docs', 'enable'], {})).rejects.toThrow(/1 of 2 items are not done yet\. Nothing was written\.[\s\S]*enable \(.*\.members\/deploy\/feature-svc-42\)/);
    expect(statuses()).toEqual({});
  });

  it('refuses an id the plan does not contain before anything is written', async () => {
    commitItems(deployWs, ['enable', 'ghost']);

    await expect(runTaskDone(ISSUE, ['enable', 'ghost'], {})).rejects.toThrow(/Task ghost does not exist/);
    expect(statuses()).toEqual({});
  });

  it('maps each id, criteria included, to its member root', () => {
    const evidence = issueRepoRoots(ISSUE, homeWs, homeWs, spanningDoc(), ['enable', 'enable.ac1', 'docs']);

    expect(evidence.roots).toEqual([homeWs, deployWs]);
    expect([...evidence.rootById!]).toEqual([['enable', deployWs], ['enable.ac1', deployWs], ['docs', homeWs]]);
    expect([...evidence.targetBranchByRoot]).toEqual([[homeWs, 'main'], [deployWs, 'main']]);
  });

  it('claim returns the checkout of the item repo and refuses a foreign repo', async () => {
    const claimed = await runTaskClaim(ISSUE, 'enable', {}, { probe: async () => 'dead' });
    expect(claimed.checkout).toBe(deployWs);
    expect(console.log).toHaveBeenCalledWith(`enable\tin_progress\t${deployWs}`);

    const doc = spanningDoc();
    doc.plan.items[1]!.repo = 'billing';
    plan.doc = doc;
    await expect(runTaskClaim(ISSUE, 'docs', {}, { probe: async () => 'dead' })).rejects.toThrow(/names repo billing, which is not a member project/);
    expect(readContinueState(homeWs, ISSUE)?.items?.docs).toBeUndefined();
  });

  it('keeps an ordinary issue on its one workspace root', async () => {
    const ordinaryWs = join(root, 'deploy', 'workspaces', 'feature-dep-3');
    makeRepo(ordinaryWs, 'feature/dep-3');
    plan.doc = { ...spanningDoc(), plan: { ...spanningDoc().plan, id: 'DEP-3', memberProjects: undefined, items: [item('one', undefined, [])] } };
    commitItems(ordinaryWs, ['one']);

    expect(issueRepoRoots('DEP-3', ordinaryWs, ordinaryWs, plan.doc as XBriefDocument, ['one'])).toEqual({ roots: [ordinaryWs], targetBranchByRoot: new Map([[ordinaryWs, 'main']]) });
    await runTaskDone('DEP-3', ['one'], {});
    expect(readContinueState(ordinaryWs, 'DEP-3')?.items?.one?.status).toBe('completed');
  });
});

describe('member file scopes', () => {
  it('finds no shared paths between items of different repos', () => {
    const enable = item('enable', 'deploy', ['src/index.ts']);
    const docs = item('docs', 'service', ['src/index.ts']);

    expect(sharedPathsBetween(enable, docs)).toEqual([]);
    expect(sharedPathsBetween(enable, item('other', 'deploy', ['src/index.ts']))).toEqual(['src/index.ts']);
    expect(sharedPathsBetween(item('a', undefined, ['src/index.ts']), item('b', undefined, ['src/index.ts']))).toEqual(['src/index.ts']);

    const result = checkClaim({
      items: [enable, docs],
      claims: { docs: { status: 'in_progress', claimedBy: 'agent-b' } },
      itemId: 'enable',
      claimant: 'agent-a',
      liveness: new Map([['agent-b', 'alive']]),
    });
    expect(result).toEqual({ ok: true, overridden: [] });
  });
});
