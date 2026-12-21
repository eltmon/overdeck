import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; gitlab_repo?: string };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

const {
  IncompleteMembershipError,
  REGISTERED_MEMBERS_FLAG,
  hasRegisteredMembers,
  issueMembersPath,
  readIssueMembersSync,
  removeIssueMemberEntry,
  reserveIssueMembers,
  resolveIssueMembers,
  setIssueMemberEntry,
} = await import('../../../src/lib/workspace-manager/issue-members.js');

let root: string;

function entry(key: string, repository: string, state: 'preparing' | 'ready' = 'ready') {
  return { key, repository, defaultBranch: 'main', targetBranch: 'main', state, ...(state === 'ready' ? { baseSha: 'a'.repeat(40) } : {}) };
}

function writeRecord(record: unknown): void {
  mkdirSync(join(root, 'home', 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify(record));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'issue-members-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const key of ['service', 'deploy', 'library']) mkdirSync(join(root, key), { recursive: true });
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service' },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
    library: { name: 'library', path: join(root, 'library'), issue_prefix: 'LIB', github_repo: 'acme/library' },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('issue membership record', () => {
  it('keeps home first across restart', async () => {
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('deploy', 'github:acme/deploy', 'preparing')]);
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('deploy', 'github:acme/deploy', 'preparing')]);
    await setIssueMemberEntry('SVC-42', entry('deploy', 'github:acme/deploy'));
    vi.resetModules();
    const reloaded = await import('../../../src/lib/workspace-manager/issue-members.js');
    const members = reloaded.resolveIssueMembers('SVC-42');
    expect(members?.map((member) => member.key)).toEqual(['service', 'deploy']);
    expect(members?.[0]?.isHome).toBe(true);
    expect(members?.[1]?.entry.state).toBe('ready');
    expect(reloaded.hasRegisteredMembers('SVC-42')).toBe(true);
    expect(JSON.parse(readFileSync(issueMembersPath('SVC-42'), 'utf-8')).members).toHaveLength(2);
  });

  it('rejects alias, traversal, symlink and changed origin', async () => {
    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), entry('../deploy', 'github:acme/deploy')] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/not a safe project key/);

    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), entry('a/b', 'github:acme/deploy')] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/not a safe project key/);

    registry.projects.alias = { name: 'alias', path: join(root, 'alias'), github_repo: 'acme/deploy' };
    mkdirSync(join(root, 'alias'));
    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), entry('deploy', 'github:acme/deploy'), entry('alias', 'github:acme/deploy')] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/alias the repository/);

    rmSync(join(root, 'alias'), { recursive: true });
    symlinkSync(join(root, 'deploy'), join(root, 'alias'));
    registry.projects.alias = { name: 'alias', path: join(root, 'alias'), github_repo: 'acme/other' };
    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), entry('deploy', 'github:acme/deploy'), entry('alias', 'github:acme/other')] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/share the checkout/);

    registry.projects.deploy!.github_repo = 'evil/deploy';
    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), entry('deploy', 'github:acme/deploy')] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/registered origin is now github:evil\/deploy/);

    await expect(reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [], 'library')).rejects.toThrow(/conflicts with the resolved home/);
  });

  it('fails closed on incomplete membership', () => {
    expect(hasRegisteredMembers('SVC-42')).toBe(false);
    expect(hasRegisteredMembers('SVC-42', { planMemberProjects: ['service'] })).toBe(false);
    expect(() => hasRegisteredMembers('SVC-42', { planMemberProjects: ['service', 'deploy'] })).toThrow(IncompleteMembershipError);
    expect(() => hasRegisteredMembers('SVC-42', { mergeSetLayout: 'members' })).toThrow(/no membership record/);

    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: 'nope' });
    expect(() => hasRegisteredMembers('SVC-42')).toThrow(IncompleteMembershipError);
    writeFileSync(issueMembersPath('SVC-42'), '{not json');
    expect(() => readIssueMembersSync('SVC-42')).toThrow(/not valid JSON/);

    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [entry('service', 'github:acme/service'), { ...entry('deploy', 'github:acme/deploy'), baseSha: undefined }] });
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/ready without a base commit/);

    registry.projects.other = { name: 'other', path: join(root, 'service'), issue_prefix: 'SVC' };
    expect(() => resolveIssueMembers('SVC-42')).toThrow(/shared by projects/);
  });

  it('refuses writes while the flag is off but keeps reads and maintenance', async () => {
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('deploy', 'github:acme/deploy')]);
    vi.stubEnv(REGISTERED_MEMBERS_FLAG, '');
    await expect(reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('library', 'github:acme/library')]))
      .rejects.toThrow(new RegExp(REGISTERED_MEMBERS_FLAG));
    expect(resolveIssueMembers('SVC-42')?.map((member) => member.key)).toEqual(['service', 'deploy']);
    await removeIssueMemberEntry('SVC-42', 'deploy');
    expect(hasRegisteredMembers('SVC-42')).toBe(false);
    expect(existsSync(issueMembersPath('SVC-42'))).toBe(true);
  });
});
