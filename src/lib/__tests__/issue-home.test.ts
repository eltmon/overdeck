/**
 * PAN-7807: choosing, keeping and suggesting the home of a ticket of a shared prefix. Real git
 * repositories and a real projects.yaml in a temp OVERDECK_HOME; only the forge is a mock.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-7807-issue-home-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = path;
  return path;
});
const discoverArtifact = vi.hoisted(() => vi.fn());
vi.mock('../forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../forge.js')>()),
  getForgeAdapter: () => ({ discoverArtifact }),
}));

mkdirSync(home, { recursive: true });
const { invalidateProjectsConfigCache, resolveProjectFromIssueSync } = await import('../projects.js');
const { IssueHomeRefusedError, issueHomeStatus, missingHomeForOutside, requireIssueHome, setIssueHome, sharedPrefixHomes, storeWorkspaceHome, suggestIssueHome } = await import('../issue-home.js');
const { hasRegisteredMembers, readIssueMembersSync, reserveIssueMembers, resolveIssueHome } = await import('../workspace-manager/issue-members.js');

const KEYS = ['analytics', 'assistant', 'monolith', 'shared-lib'] as const;
const checkout = (key: string) => join(home, 'code', key);
const recordPath = join(home, 'issue-members', 'acme-3.json');
const record = () => JSON.parse(readFileSync(recordPath, 'utf-8'));
const git = (key: string, ...args: string[]) => execFileSync('git', args, { cwd: checkout(key), stdio: 'pipe' });
const workspaceOf = (key: string) => join(checkout(key), 'workspaces', 'feature-acme-3');
const entry = (key: string) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'preparing' as const });

function writeProjects(keys: readonly string[], extra = ''): void {
  const yaml = keys.map((key) => `  ${key}:\n    name: ${key} app\n    path: ${checkout(key)}\n    issue_prefix: ACME\n    github_repo: acme/${key}\n`);
  writeFileSync(join(home, 'projects.yaml'), `projects:\n${yaml.join('')}${extra}`);
  invalidateProjectsConfigCache();
}

beforeEach(() => {
  for (const key of KEYS) {
    mkdirSync(checkout(key), { recursive: true });
    git(key, 'init', '-q', '-b', 'main');
    git(key, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
  }
  writeProjects(KEYS);
  discoverArtifact.mockReset().mockResolvedValue(null);
});
afterEach(() => { for (const dir of ['code', 'issue-members']) rmSync(join(home, dir), { recursive: true, force: true }); });
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('issueHomeStatus and requireIssueHome', () => {
  it('names the sharers and how to choose, for a homeless ticket', () => {
    const message = 'ACME-3 has no home project. The prefix ACME is shared by analytics, assistant, monolith and shared-lib. '
      + 'Choose one with "pan project home ACME-3=<project>", or on the order book\'s page.';
    expect(issueHomeStatus('acme-3')).toEqual({
      kind: 'missing', prefix: 'ACME', sharers: KEYS.map((key) => ({ key, name: `${key} app` })), message,
    });
    expect(() => requireIssueHome('ACME-3')).toThrow(message);
    expect(() => resolveIssueHome('ACME-3')).toThrow(message);
  });

  it('answers the home, and null for a prefix nobody claims', async () => {
    await setIssueHome('ACME-3', 'monolith');
    expect(issueHomeStatus('ACME-3')).toMatchObject({ kind: 'home', project: { projectKey: 'monolith' } });
    expect(requireIssueHome('ACME-3')?.projectPath).toBe(checkout('monolith'));
    expect(issueHomeStatus('NONE-1')).toEqual({ kind: 'unclaimed' });
    expect(requireIssueHome('not an id')).toBeNull();
  });

  it('refuses when one claimant is left and it is not the stored home', async () => {
    await setIssueHome('ACME-3', 'monolith');
    writeProjects(['analytics']);
    expect(resolveProjectFromIssueSync('ACME-3')?.projectKey).toBe('analytics');
    expect(() => requireIssueHome('ACME-3')).toThrow(/home project monolith, which no longer uses the prefix ACME/);
    await setIssueHome('ACME-3', 'analytics');
    expect(requireIssueHome('ACME-3')?.projectKey).toBe('analytics');
  });

  it('names the file of a record that cannot be read, and does not replace it', async () => {
    mkdirSync(join(home, 'issue-members'), { recursive: true });
    writeFileSync(recordPath, '{broken');
    expect(() => requireIssueHome('ACME-3')).toThrow(recordPath);
    await expect(setIssueHome('ACME-3', 'monolith')).rejects.toThrow(recordPath);
    expect(readFileSync(recordPath, 'utf-8')).toBe('{broken');
  });
});

describe('missingHomeForOutside', () => {
  it('is the refusal without a path of this machine and without angle brackets, and null for a ticket that can run', async () => {
    expect(missingHomeForOutside('ACME-3')).toMatchObject({
      sharers: KEYS.map((key) => ({ key })),
      message: expect.stringMatching(/^ACME-3 has no home project\. .*Choose one with "pan project home ACME-3=PROJECT", or/),
    });
    mkdirSync(join(home, 'issue-members'), { recursive: true });
    writeFileSync(recordPath, '{broken');
    expect(missingHomeForOutside('ACME-3')?.message).toBe('ACME-3 has no home project, because its record acme-3.json cannot be read. An operator must repair that file.');
    rmSync(recordPath);
    await setIssueHome('ACME-3', 'monolith');
    expect(missingHomeForOutside('ACME-3')).toBeNull();
    expect(missingHomeForOutside('NONE-1')).toBeNull();
  });
});

describe('setIssueHome', () => {
  it('stores a home-only record that readers of members do not see', async () => {
    await setIssueHome('acme-3', 'monolith');
    expect(record()).toEqual({ version: 1, issue: 'ACME-3', home: 'monolith', members: [] });
    expect(statSync(recordPath).mode & 0o777).toBe(0o600);
    expect(readIssueMembersSync('ACME-3')).toBeNull();
    expect(hasRegisteredMembers('ACME-3')).toBe(false);
    expect(discoverArtifact).not.toHaveBeenCalled();
  });

  it('moves a home that holds no work, after it read the open pull requests of the old one', async () => {
    await setIssueHome('ACME-3', 'monolith');
    await setIssueHome('ACME-3', 'assistant');
    expect(record().home).toBe('assistant');
    expect(discoverArtifact).toHaveBeenCalledTimes(1);
    expect(discoverArtifact).toHaveBeenCalledWith(expect.objectContaining({ sourceBranch: 'feature/acme-3', repository: 'acme/monolith' }));
  });

  it.each([
    ['a workspace', () => { mkdirSync(workspaceOf('monolith'), { recursive: true }); }, () => workspaceOf('monolith')],
    ['a local branch', () => { git('monolith', 'branch', 'feature/acme-3'); }, () => `branch feature/acme-3 in ${checkout('monolith')}`],
    ['an origin branch', () => { git('monolith', 'update-ref', 'refs/remotes/origin/feature/acme-3', 'HEAD'); }, () => `branch origin/feature/acme-3 in ${checkout('monolith')}`],
    ['an open pull request', () => { discoverArtifact.mockResolvedValue({ url: 'https://github.com/acme/monolith/pull/7', id: '7' }); }, () => 'https://github.com/acme/monolith/pull/7'],
    ['attached members', async () => { await reserveIssueMembers('ACME-3', entry('monolith'), [entry('assistant')]); }, () => 'attached projects monolith and assistant'],
  ])('refuses to move a home that has %s', async (_what, arrange, found) => {
    await setIssueHome('ACME-3', 'monolith');
    await arrange();
    const before = readFileSync(recordPath, 'utf-8');
    const error = await setIssueHome('ACME-3', 'analytics').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(IssueHomeRefusedError);
    expect((error as Error).message).toContain('ACME-3 cannot have the home project analytics');
    expect((error as Error).message).toContain('monolith');
    expect((error as Error).message).toContain(found());
    expect(readFileSync(recordPath, 'utf-8')).toBe(before);
    expect(resolveProjectFromIssueSync('ACME-3')?.projectKey).toBe('monolith');
  });

  it('refuses when the open pull requests cannot be read', async () => {
    await setIssueHome('ACME-3', 'monolith');
    discoverArtifact.mockRejectedValue(new Error('offline'));
    await expect(setIssueHome('ACME-3', 'analytics')).rejects.toThrow('Overdeck could not check the open pull requests of acme/monolith');
    expect(record().home).toBe('monolith');
  });

  it('refuses a homeless ticket whose branch is in another sharer, without a call to the forge', async () => {
    git('assistant', 'branch', 'feature/acme-3');
    await expect(setIssueHome('ACME-3', 'monolith')).rejects.toThrow(/assistant has the branch feature\/acme-3/);
    await setIssueHome('ACME-3', 'assistant');
    expect(record().home).toBe('assistant');
    expect(discoverArtifact).not.toHaveBeenCalled();
  });

  it('stores the home that a workspace already gives, also when another sharer keeps a stale branch', async () => {
    mkdirSync(workspaceOf('monolith'), { recursive: true });
    git('assistant', 'branch', 'feature/acme-3');
    await setIssueHome('ACME-3', 'monolith');
    rmSync(workspaceOf('monolith'), { recursive: true });
    expect(resolveProjectFromIssueSync('ACME-3')?.projectKey).toBe('monolith');
  });

  it('refuses a project that does not use the prefix', async () => {
    await expect(setIssueHome('ACME-3', 'nobody')).rejects.toThrow('nobody does not use the prefix ACME');
    await expect(setIssueHome('NONE-3', 'monolith')).rejects.toBeInstanceOf(IssueHomeRefusedError);
  });

  it('writes nothing for a prefix with one claimant', async () => {
    writeProjects(['monolith']);
    await setIssueHome('ACME-3', 'monolith');
    expect(() => record()).toThrow(/ENOENT/);
  });
});

describe('a membership record of a ticket with a chosen home', () => {
  it('keeps the home when members are attached', async () => {
    await setIssueHome('ACME-3', 'monolith');
    await reserveIssueMembers('ACME-3', entry('monolith'), [entry('assistant')]);
    expect(record()).toMatchObject({ home: 'monolith', members: [{ key: 'monolith' }, { key: 'assistant' }] });
    expect(resolveProjectFromIssueSync('ACME-3')?.projectKey).toBe('monolith');
  });

  it('refuses a writer that names another home', async () => {
    await setIssueHome('ACME-3', 'monolith');
    const { updateIssueMembers } = await import('../workspace-manager/issue-members.js');
    await expect(updateIssueMembers('ACME-3', () => ({ version: 1, issue: 'ACME-3', home: 'assistant', members: [entry('assistant')] })))
      .rejects.toThrow(/home is monolith/);
    expect(record().home).toBe('monolith');
  });
});

describe('storeWorkspaceHome', () => {
  it('stores the project of the workspace for a ticket without a stored home', async () => {
    await storeWorkspaceHome('ACME-3', checkout('assistant'));
    expect(record().home).toBe('assistant');
  });

  it('refuses a workspace outside the stored home and never moves it', async () => {
    await setIssueHome('ACME-3', 'monolith');
    await expect(storeWorkspaceHome('ACME-3', checkout('assistant'))).rejects.toThrow('ACME-3 has the home project monolith');
    expect(record().home).toBe('monolith');
  });

  it('does nothing for a name that is no ticket or a prefix with one claimant', async () => {
    await storeWorkspaceHome('my-feature', checkout('assistant'));
    writeProjects(['assistant']);
    await storeWorkspaceHome('ACME-3', checkout('assistant'));
    expect(() => record()).toThrow(/ENOENT/);
  });
});

describe('sharedPrefixHomes', () => {
  it('lists the shared prefixes with the stored homes and those that a workspace gives', async () => {
    writeProjects(['analytics', 'monolith'], `  alone:\n    name: Alone\n    path: ${checkout('assistant')}\n    issue_prefix: SOLO\n`);
    await setIssueHome('ACME-1', 'monolith');
    mkdirSync(workspaceOf('analytics'), { recursive: true }); // ACME-3
    mkdirSync(join(checkout('analytics'), 'workspaces', 'feature-pan-9'), { recursive: true });
    mkdirSync(join(checkout('analytics'), 'workspaces', 'scratch'), { recursive: true });
    // The home of ACME-4 left the prefix, so ACME-4 has none.
    writeFileSync(join(home, 'issue-members', 'acme-4.json'), JSON.stringify({ version: 1, issue: 'ACME-4', home: 'shared-lib', members: [] }));

    expect(await sharedPrefixHomes()).toEqual({
      shared: { ACME: [{ key: 'analytics', name: 'analytics app' }, { key: 'monolith', name: 'monolith app' }] },
      homes: { 'ACME-1': 'monolith', 'ACME-3': 'analytics' },
    });
  });

  it('is empty when no prefix is shared', async () => {
    writeProjects(['monolith']);
    mkdirSync(workspaceOf('monolith'), { recursive: true });
    expect(await sharedPrefixHomes()).toEqual({ shared: {}, homes: {} });
  });
});

describe('suggestIssueHome', () => {
  const draft = (key: string) => {
    mkdirSync(join(checkout(key), '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(checkout(key), '.pan', 'drafts', 'acme-3.md'), '# plan\n');
  };

  it('prefers a branch, then a draft, then a label', async () => {
    expect(await suggestIssueHome('ACME-3', ['bug'])).toBeNull();
    expect(await suggestIssueHome('ACME-3', ['bug', 'Shared-Lib'])).toEqual({ key: 'shared-lib', reason: 'the ticket has the label Shared-Lib' });
    expect(await suggestIssueHome('ACME-3', ['analytics app'])).toMatchObject({ key: 'analytics' });
    draft('monolith');
    expect(await suggestIssueHome('ACME-3', ['shared-lib'])).toEqual({ key: 'monolith', reason: 'monolith has a draft or a spec for it' });
    git('assistant', 'branch', 'feature/acme-3');
    expect(await suggestIssueHome('ACME-3', ['shared-lib'])).toEqual({ key: 'assistant', reason: 'assistant has the branch feature/acme-3' });
  });

  it('passes over evidence that names two sharers', async () => {
    draft('monolith');
    draft('assistant');
    expect(await suggestIssueHome('ACME-3', ['analytics', 'monolith'])).toBeNull();
    expect(await suggestIssueHome('ACME-3', ['analytics'])).toMatchObject({ key: 'analytics' });
  });

  it('stores nothing, and suggests nothing for a ticket that has a home', async () => {
    await suggestIssueHome('ACME-3', ['analytics']);
    expect(() => record()).toThrow(/ENOENT/);
    await setIssueHome('ACME-3', 'monolith');
    expect(await suggestIssueHome('ACME-3', ['analytics'])).toBeNull();
  });
});
