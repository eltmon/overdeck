import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderIsolationClaudeSettings, writeIsolationFiles } from '../claude-settings.js';
import { buildIsolationPolicy, type IsolationPolicy } from '../policy.js';

function policy(overdeckHome = '/home/op/.overdeck', allowDocker = false, found: { home?: string[]; overdeck?: string[] } = {}): IsolationPolicy {
  return buildIsolationPolicy({
    overdeckHome,
    homeDir: '/home/op',
    workspace: '/r/ws',
    repoRoots: ['/r/ws'],
    gitDirs: [{ commonDir: '/r/.git', gitDir: '/r/.git/worktrees/ws' }],
    owner: { kind: 'agent', id: 'agent-pan-1' },
    herdrSessionsDir: '/home/op/.config/herdr/sessions',
    tmuxSocketDir: '/tmp/tmux-1000',
    xdgRuntimeDir: '/run/user/1000',
    allowDocker,
    extraAllowWrite: [],
    agentCacheDir: `${overdeckHome}/agent-caches/agent/agent-pan-1`,
    homeSecretPaths: found.home ?? [],
    overdeckSecretPaths: found.overdeck ?? [],
    homeAllowReadPaths: [],
  });
}

type Settings = {
  sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; network: { allowAllUnixSockets: boolean }; filesystem: Record<string, string[]> };
  permissions: { deny: string[] };
  hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
};

describe('renderIsolationClaudeSettings (PAN-5754 WI-4)', () => {
  it('turns every denyRead path into a Read(//…) rule and never emits a single-slash rule', () => {
    const p = policy();
    const settings = renderIsolationClaudeSettings(p, '/home/op/.overdeck/bin/agent-isolation-guard', '/x/policy.json') as unknown as Settings;
    for (const path of p.denyRead) expect(settings.permissions.deny).toContain(`Read(/${path})`);
    for (const path of p.denyWrite) expect(settings.permissions.deny).toContain(`Edit(/${path}/**)`);
    expect(settings.permissions.deny).toContain('Read(//home/op/.overdeck/internal-token)');
    for (const rule of settings.permissions.deny) expect(rule).not.toMatch(/^\w+\(\/[^/]/);
  });

  it('carries Read and Edit rules and sandbox denies for the secrets found at launch (PAN-6231)', () => {
    const home = ['/home/op/snap/firefox/common/.mozilla', '/home/op/.config/BraveSoftware', '/home/op/.config/Overdeck', '/home/op/.local/share/keyrings', '/home/op/.netrc'];
    const overdeck = ['/home/op/.overdeck/mcp-relay', '/home/op/.overdeck/push/vapid.json'];
    const settings = renderIsolationClaudeSettings(policy('/home/op/.overdeck', false, { home, overdeck }), '/g', '/p') as unknown as Settings;
    for (const path of [...home, ...overdeck]) {
      expect(settings.permissions.deny).toContain(`Read(/${path})`);
      expect(settings.permissions.deny).toContain(`Read(/${path}/**)`);
      expect(settings.permissions.deny).toContain(`Edit(/${path}/**)`);
      expect(settings.sandbox.filesystem.denyRead).toContain(path);
      expect(settings.sandbox.filesystem.denyWrite).toContain(path);
    }
  });

  it('runs every Bash command in the sandbox with no unsandboxed retry', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p') as unknown as Settings;
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(settings.sandbox.failIfUnavailable).toBe(true);
    expect(settings.sandbox.filesystem.allowRead).toEqual(['/home/op/.overdeck/agent-tokens/agent/agent-pan-1']);
  });

  it('denies every Unix socket by default and allows them only with Docker access', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p') as unknown as Settings;
    expect(settings.sandbox.network.allowAllUnixSockets).toBe(false);
    const docker = renderIsolationClaudeSettings(policy('/home/op/.overdeck', true), '/g', '/p') as unknown as Settings;
    expect(docker.sandbox.network.allowAllUnixSockets).toBe(true);
  });

  it('wires the write guard hook with the policy file', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/home/op/.overdeck/bin/agent-isolation-guard', "/x/it's/policy.json") as unknown as Settings;
    const [entry] = settings.hooks.PreToolUse;
    expect(entry!.matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
    expect(entry!.hooks[0]!.command).toBe(`OVERDECK_ISOLATION_POLICY='/x/it'\\''s/policy.json' '/home/op/.overdeck/bin/agent-isolation-guard'`);
  });
});

describe('writeIsolationFiles', () => {
  let home: string;
  const originalHome = process.env.OVERDECK_HOME;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-5754-settings-'));
    process.env.OVERDECK_HOME = home;
  });
  afterEach(async () => {
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('writes 0600 claude-settings.json and policy.json under isolation/<kind>/<id>/', async () => {
    const { settingsFile, policyFile } = await writeIsolationFiles({ kind: 'agent', id: 'agent-pan-1' }, policy(home));
    expect(settingsFile).toBe(join(home, 'isolation', 'agent', 'agent-pan-1', 'claude-settings.json'));
    expect(policyFile).toBe(join(home, 'isolation', 'agent', 'agent-pan-1', 'policy.json'));
    expect((await stat(settingsFile)).mode & 0o777).toBe(0o600);
    expect((await stat(policyFile)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, 'isolation', 'agent', 'agent-pan-1'))).mode & 0o777).toBe(0o700);
    const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as Settings;
    expect(settings.hooks.PreToolUse[0]!.hooks[0]!.command).toContain(policyFile);
    expect(settings.hooks.PreToolUse[0]!.hooks[0]!.command).toContain(join(home, 'bin', 'agent-isolation-guard'));
  });

  it('refuses an owner id that is not one path segment', async () => {
    await expect(writeIsolationFiles({ kind: 'conversation', id: '../x' }, policy(home))).rejects.toThrow('invalid owner id');
  });
});
