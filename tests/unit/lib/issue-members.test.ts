import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; gitlab_repo?: string };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

// The real lookup over a registry that each test sets.
vi.mock('../../../src/lib/projects.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/lib/projects.js')>();
  return {
    getProjectSync: (key: string) => registry.projects[key] ?? null,
    projectsForPrefix: (prefix: string) => real.projectsForPrefix(prefix, { projects: { ...registry.projects } }),
    resolveProjectFromIssueSync: (issueId: string) => real.resolveProjectFromIssueSync(issueId, [], { projects: { ...registry.projects } }),
  };
});

const {
  IncompleteMembershipError,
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

  });

  it('keeps its home when a second project joins the prefix, and refuses an issue that has none', async () => {
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('deploy', 'github:acme/deploy')]);
    registry.projects.other = { name: 'other', path: join(root, 'other'), issue_prefix: 'SVC' };
    expect(resolveIssueMembers('SVC-42')?.map((member) => member.key)).toEqual(['service', 'deploy']);
    const refused = reserveIssueMembers('SVC-43', entry('service', 'github:acme/service'), []);
    await expect(refused).rejects.toThrow('SVC-43 has no home project. The prefix SVC is shared by service and other.');
    await expect(refused).rejects.toBeInstanceOf(IncompleteMembershipError);
  });

  it('answers a home-only record as no record (PAN-7807)', () => {
    writeRecord({ version: 1, issue: 'SVC-42', home: 'service', members: [] });
    expect(readIssueMembersSync('SVC-42')).toBeNull();
    expect(resolveIssueMembers('SVC-42')).toBeNull();
    expect(hasRegisteredMembers('SVC-42')).toBe(false);
    expect(() => hasRegisteredMembers('SVC-42', { mergeSetLayout: 'members' })).toThrow(/no membership record/);
  });

  it('writes new members with no host setting, reads them back and removes one', async () => {
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('deploy', 'github:acme/deploy')]);
    await reserveIssueMembers('SVC-42', entry('service', 'github:acme/service'), [entry('library', 'github:acme/library')]);
    expect(resolveIssueMembers('SVC-42')?.map((member) => member.key)).toEqual(['service', 'deploy', 'library']);
    await removeIssueMemberEntry('SVC-42', 'deploy');
    expect(resolveIssueMembers('SVC-42')?.map((member) => member.key)).toEqual(['service', 'library']);
  });
});
