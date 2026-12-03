import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildIsolationPolicy, serializePolicy, type IsolationPolicyInput } from '../policy.js';
import { resolveIsolationPolicyInput } from '../policy-input.js';

const HOME = '/home/op';
const OD = '/home/op/.overdeck';

function input(overrides: Partial<IsolationPolicyInput> = {}): IsolationPolicyInput {
  return {
    overdeckHome: OD,
    homeDir: HOME,
    workspace: '/r/workspaces/feature-pan-1',
    repoRoots: ['/r/workspaces/feature-pan-1'],
    gitCommonDirs: ['/r/.git'],
    owner: { kind: 'agent', id: 'agent-pan-1' },
    herdrSessionsDir: '/home/op/.config/herdr/sessions',
    tmuxSocketDir: '/tmp/tmux-1000',
    xdgRuntimeDir: '/run/user/1000',
    allowDocker: false,
    extraAllowWrite: [],
    existingCacheDirs: ['/home/op/.npm', '/home/op/.bun', '/home/op/.cache'],
    ...overrides,
  };
}

describe('buildIsolationPolicy (PAN-5754 D-8)', () => {
  it('denies the internal token for read and write and re-allows only the own token dir', () => {
    const policy = buildIsolationPolicy(input());
    expect(policy.denyRead).toContain(`${OD}/internal-token`);
    expect(policy.denyWrite).toContain(`${OD}/internal-token`);
    expect(policy.allowRead).toEqual([`${OD}/agent-tokens/agent/agent-pan-1`]);
    expect(policy.denyRead).toContain(`${OD}/agent-tokens`);
    expect(policy.denyRead.some((path) => path.includes('agent-pan-2'))).toBe(false);
    for (const secret of ['access-tokens.json', 'machine-key.json', 'credentials', 'browser-profiles', 'vault', 'cliproxy']) {
      expect(policy.denyRead).toContain(`${OD}/${secret}`);
    }
  });

  it('allows the git common dir but denies its hooks and config and the workspace .git, .claude and .mcp.json', () => {
    const policy = buildIsolationPolicy(input({ repoRoots: ['/r/workspaces/feature-pan-1', '/r/workspaces/feature-pan-1/api'] }));
    expect(policy.allowWrite).toContain('/r/.git');
    expect(policy.denyWrite).toEqual(expect.arrayContaining([
      '/r/.git/hooks',
      '/r/.git/config',
      '/r/workspaces/feature-pan-1/.git',
      '/r/workspaces/feature-pan-1/api/.git',
      '/r/workspaces/feature-pan-1/.claude',
      '/r/workspaces/feature-pan-1/.mcp.json',
    ]));
  });

  it('keeps a plain clone writable: its .git is the common dir, only hooks/ and config are denied', () => {
    const policy = buildIsolationPolicy(input({ workspace: '/r', repoRoots: ['/r'], gitCommonDirs: ['/r/.git'] }));
    expect(policy.allowWrite).toContain('/r/.git');
    expect(policy.denyWrite).not.toContain('/r/.git');
    expect(policy.denyWrite).toEqual(expect.arrayContaining(['/r/.git/hooks', '/r/.git/config']));
  });

  it('masks the docker socket unless allowDocker', () => {
    expect(buildIsolationPolicy(input()).maskedSocketDirs).toEqual(expect.arrayContaining(['/var/run/docker.sock', '/run/docker.sock']));
    const allowed = buildIsolationPolicy(input({ allowDocker: true }));
    expect(allowed.maskedSocketDirs).not.toContain('/var/run/docker.sock');
    expect(allowed.denyRead).not.toContain('/var/run/docker.sock');
  });

  it('masks every terminal-backend socket dir for read and write and creates the missing ones', () => {
    const policy = buildIsolationPolicy(input({ extraAllowWrite: ['/data/x'] }));
    expect(policy.allowWrite).toContain('/data/x');
    for (const dir of ['/home/op/.config/herdr/sessions', '/tmp/tmux-1000', `${OD}/sockets`, '/run/user/1000', '/tmp/.X11-unix']) {
      expect(policy.maskedSocketDirs).toContain(dir);
      expect(policy.denyRead).toContain(dir);
      expect(policy.denyWrite).toContain(dir);
    }
    expect(policy.mkdirBeforeLaunch).toEqual(['/home/op/.config/herdr/sessions', '/tmp/tmux-1000', `${OD}/sockets`]);
  });

  it('allows exactly the DB files, logs/, tmp/ and the admission queue inside OVERDECK_HOME', () => {
    const policy = buildIsolationPolicy(input());
    const underHome = policy.allowWrite.filter((path) => path === OD || path.startsWith(`${OD}/`)).sort();
    const dbs = ['overdeck.db', 'panopticon.db', 'cache.db'].flatMap((db) => [db, `${db}-wal`, `${db}-shm`]);
    expect(underHome).toEqual([...dbs, 'logs', 'tmp', 'verification-workers/admission'].map((entry) => `${OD}/${entry}`).sort());
    expect(policy.allowWrite.some((path) => path.startsWith(`${OD}/agent-api`))).toBe(false);
    expect(policy.allowWrite).not.toContain(`${OD}/bin`);
  });

  it('allows the existing caches but denies their executable subdirectories', () => {
    const policy = buildIsolationPolicy(input());
    expect(policy.allowWrite).toEqual(expect.arrayContaining(['/home/op/.npm', '/home/op/.bun', '/home/op/.cache']));
    expect(policy.denyWrite).toEqual(expect.arrayContaining(['/home/op/.bun/bin', '/home/op/.npm/_npx', '/home/op/.cache/ms-playwright']));
    expect(policy.denyWrite).not.toContain('/home/op/.cargo/bin');
  });

  it('serializes the guard hook view of the policy', () => {
    const policy = buildIsolationPolicy(input());
    expect(JSON.parse(serializePolicy(policy))).toEqual({ version: 1, allowWrite: policy.allowWrite, denyWrite: policy.denyWrite });
  });
});

describe('resolveIsolationPolicyInput', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('finds the workspace repo, a child repo and their git common dirs', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-policy-')));
    execFileSync('git', ['init', '-q', dir]);
    const child = join(dir, 'api');
    await mkdir(child);
    execFileSync('git', ['init', '-q', child]);
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'docs', 'README.md'), 'x');

    const resolved = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, { agents: { isolation: { allow_docker: true, allow_write: ['/srv/x'] } } });
    expect(resolved.allowDocker).toBe(true);
    expect(resolved.extraAllowWrite).toEqual(['/srv/x']);
    const policy = buildIsolationPolicy(resolved);
    expect(policy.denyWrite).not.toContain(join(dir, '.git'));
    expect(policy.allowWrite).toContain(join(dir, '.git'));
    expect(resolved.repoRoots).toEqual([dir, child]);
    expect(resolved.gitCommonDirs).toEqual([join(dir, '.git'), join(child, '.git')]);
    expect(resolved.tmuxSocketDir).toMatch(/\/tmux-\d+$/);
    expect(resolved.owner).toEqual({ kind: 'agent', id: 'agent-pan-1' });
  });
});
