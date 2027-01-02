import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderBashEnvFile, readOnlyWithinRules, renderIsolationClaudeSettings, transcriptReadRules, writeIsolationFiles } from '../claude-settings.js';
import { claudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { buildDelegatedIsolationPolicy, buildIsolationPolicy, type IsolationPolicy } from '../policy.js';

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
    homeTranscriptPaths: [],
    claudeProjectsDir: '/home/op/.claude/projects',
    ownClaudeProjectDirs: ['/home/op/.claude/projects/-r-ws'],
    projectConfigPaths: [],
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
    const settings = renderIsolationClaudeSettings(p, '/home/op/.overdeck/bin/agent-isolation-guard', '/x/policy.json', '/n/node') as unknown as Settings;
    for (const path of p.denyRead.filter((entry) => entry !== p.claudeProjects.root)) expect(settings.permissions.deny).toContain(`Read(/${path})`);
    for (const path of p.denyWrite) expect(settings.permissions.deny).toContain(`Edit(/${path}/**)`);
    expect(settings.permissions.deny).toContain('Read(//home/op/.overdeck/internal-token)');
    for (const rule of settings.permissions.deny) expect(rule).not.toMatch(/^\w+\(\/[^/]/);
  });

  it('carries Read and Edit rules and sandbox denies for the secrets found at launch (PAN-6231)', () => {
    const home = ['/home/op/snap/firefox/common/.mozilla', '/home/op/.config/BraveSoftware', '/home/op/.config/Overdeck', '/home/op/.local/share/keyrings', '/home/op/.netrc'];
    const overdeck = ['/home/op/.overdeck/mcp-relay', '/home/op/.overdeck/push/vapid.json'];
    const settings = renderIsolationClaudeSettings(policy('/home/op/.overdeck', false, { home, overdeck }), '/g', '/p', '/n/node') as unknown as Settings;
    for (const path of [...home, ...overdeck]) {
      expect(settings.permissions.deny).toContain(`Read(/${path})`);
      expect(settings.permissions.deny).toContain(`Read(/${path}/**)`);
      expect(settings.permissions.deny).toContain(`Edit(/${path}/**)`);
      expect(settings.sandbox.filesystem.denyRead).toContain(path);
      expect(settings.sandbox.filesystem.denyWrite).toContain(path);
    }
  });

  it('runs every Bash command in the sandbox with no unsandboxed retry', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p', '/n/node') as unknown as Settings;
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(settings.sandbox.failIfUnavailable).toBe(true);
    expect(settings.sandbox.filesystem.allowRead).toEqual(['/home/op/.overdeck/agent-tokens/agent/agent-pan-1', '/home/op/.claude/projects/-r-ws']);
  });

  it('denies every Unix socket by default and allows them only with Docker access', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p', '/n/node') as unknown as Settings;
    expect(settings.sandbox.network.allowAllUnixSockets).toBe(false);
    const docker = renderIsolationClaudeSettings(policy('/home/op/.overdeck', true), '/g', '/p', '/n/node') as unknown as Settings;
    expect(docker.sandbox.network.allowAllUnixSockets).toBe(true);
  });

  it('denies the file tools .claude and .mcp.json in every directory of every writable root (PAN-6284)', () => {
    const p = policy();
    const { deny } = (renderIsolationClaudeSettings(p, '/g', '/p', '/n/node') as unknown as Settings).permissions;
    expect(p.allowWrite).toContain('/r/ws');
    for (const root of p.allowWrite) {
      expect(deny).toContain(`Edit(/${root}/**/.claude/**)`);
      expect(deny).toContain(`Edit(/${root}/**/.mcp.json)`);
    }
    // The Linux sandbox ignores a pattern, so none may stand in for a literal path there.
    for (const path of (renderIsolationClaudeSettings(p, '/g', '/p', '/n/node') as unknown as Settings).sandbox.filesystem.denyWrite!) expect(path).not.toContain('*');
  });

  it("adds Overdeck's own hooks and deny rules beside the write guard (PAN-6284)", () => {
    const entry = (command: string) => ({ hooks: [{ type: 'command', command }] });
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p', '/n/node', {
      hooks: { Stop: [entry('memory')], PreToolUse: [entry('extra')] },
      deny: ['Bash(tmux send-keys:*)'],
    }) as unknown as Settings & { hooks: { Stop: unknown[] } };
    expect(settings.hooks.Stop).toEqual([entry('memory')]);
    expect(settings.hooks.PreToolUse.map((hook) => hook.hooks[0]!.command)).toEqual(['extra', "OVERDECK_ISOLATION_POLICY='/p' '/n/node' '/g' || exit 2"]);
    expect(settings.permissions.deny).toContain('Bash(tmux send-keys:*)');
  });

  it('wires the write guard hook with the policy file', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/home/op/.overdeck/bin/agent-isolation-guard', "/x/it's/policy.json", '/n/node') as unknown as Settings;
    const [entry] = settings.hooks.PreToolUse;
    expect(entry!.matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
    expect(entry!.hooks).toEqual([{
      type: 'command',
      command: `OVERDECK_ISOLATION_POLICY='/x/it'\\''s/policy.json' '/n/node' '/home/op/.overdeck/bin/agent-isolation-guard' || exit 2`,
      onFailure: 'block',
    }]);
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
    const { settingsFile, policyFile } = await writeIsolationFiles({ kind: 'agent', id: 'agent-pan-1' }, policy(home), '/n/node');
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
    await expect(writeIsolationFiles({ kind: 'conversation', id: '../x' }, policy(home), '/n/node')).rejects.toThrow('invalid owner id');
  });
});

describe('transcript Read rules (PAN-7023)', () => {
  const ROOT = '/home/op/.claude/projects';

  /** Whether a rule denies the entry `name` of ROOT, matching as Claude Code does: `*` within a name, classes, no case. */
  function denies(rules: readonly string[], name: string): boolean {
    return rules.some((rule) => {
      const pattern = rule.slice(`Read(/${ROOT}/`.length, -1).replace(/\*/g, '[^/]*');
      return new RegExp(`^${pattern}$`, 'i').test(name);
    });
  }

  it('denies every other directory of the root and leaves only the own one readable', () => {
    const own = '-home-op-r-workspaces-feature-pan-1';
    const rules = transcriptReadRules(ROOT, [`${ROOT}/${own}`]);
    expect(denies(rules, own)).toBe(false);
    // Every way another name can relate to the own one: longer, shorter, one character off, unrelated.
    const others = [
      `${own}0`, `${own}-slot-2`, `${own}.jsonl`, own.slice(0, -1), '-', '-home-op-r', '-home-op-r-workspaces-feature-pan-2',
      '-home-op-r-workspaces-feature-pan-', '-home-op-R2', 'loose.jsonl', '_x', 'C--Users-op',
      ...Array.from(own, (char, at) => `${own.slice(0, at)}${char === 'z' ? 'y' : 'z'}${own.slice(at + 1)}`),
      ...Array.from(own, (char, at) => `${own.slice(0, at)}${char === '-' ? '0' : '-'}${own.slice(at + 1)}`),
    ];
    for (const other of others) expect(denies(rules, other), other).toBe(true);
  });

  it('keeps two own directories readable and denies what lies between them', () => {
    const rules = transcriptReadRules(ROOT, [`${ROOT}/-link-ws`, `${ROOT}/-real-ws`]);
    expect(denies(rules, '-link-ws')).toBe(false);
    expect(denies(rules, '-real-ws')).toBe(false);
    for (const other of ['-link-wt', '-real-w', '-leal-ws', '-link-ws-2']) expect(denies(rules, other), other).toBe(true);
  });

  it('denies the whole root when the agent has no directory in it', () => {
    expect(transcriptReadRules(ROOT, [])).toEqual([`Read(/${ROOT})`, `Read(/${ROOT}/**)`]);
  });

  it('renders the complement in place of a rule on the root, which would block the own directory too', () => {
    const settings = renderIsolationClaudeSettings(policy(), '/g', '/p', '/n/node') as unknown as Settings;
    const read = settings.permissions.deny.filter((rule) => rule.startsWith(`Read(/${ROOT}`));
    expect(read).not.toContain(`Read(/${ROOT})`);
    expect(read).not.toContain(`Read(/${ROOT}/**)`);
    expect(denies(read, '-r-ws')).toBe(false);
    expect(denies(read, '-r-other')).toBe(true);
    expect(settings.sandbox.filesystem.denyRead).toContain(ROOT);
    expect(settings.sandbox.filesystem.denyWrite).toContain(ROOT);
  });

  it('gives no other exception to the file tools: the own token and the ssh files stay denied to them', () => {
    const settings = renderIsolationClaudeSettings(policy('/home/op/.overdeck', false, { home: ['/home/op/.ssh'] }), '/g', '/p', '/n/node') as unknown as Settings;
    expect(settings.permissions.deny).toContain('Read(//home/op/.overdeck/agent-tokens/**)');
    expect(settings.permissions.deny).toContain('Read(//home/op/.ssh/**)');
  });
});

/** Whether one of the `Read` rules denies `path`, matching as Claude Code does: `*` within a name, `**` below, classes, no case. */
function readDenied(rules: readonly string[], path: string): boolean {
  return rules.filter((rule) => rule.startsWith('Read(//')).some((rule) => {
    const pattern = rule.slice('Read(/'.length, -1).replace(/\\.|\[[^\]]*\]|[.+(){}|$^]|\*+/g, (part) => (/^[[\\]/.test(part) ? part : part.startsWith('*') ? '[^/]*' : `\\${part}`));
    return new RegExp(`^${pattern}(?:/.*)?$`, 'i').test(path);
  });
}

describe('readOnlyWithinRules (PAN-8188)', () => {
  const ROOTS = ['/home/op/Projects/shop', '/home/op/.overdeck/conversation-attachments/mbot-1'];
  const denied = (path: string) => readDenied(readOnlyWithinRules(ROOTS), path);

  it('leaves the given directories readable, and every directory on the way to them', () => {
    for (const path of [...ROOTS, `${ROOTS[0]}/src/a.ts`, `${ROOTS[0]}/My notes.md`, `${ROOTS[1]}/notes.txt`, '/home', '/home/op', '/home/op/Projects']) expect(denied(path), path).toBe(false);
  });

  it('denies everything beside them, also what is created later', () => {
    for (const path of [
      '/etc/passwd', '/home/ada/plan.md', '/home/op/notes.txt', '/home/op/Documents/tax.pdf', '/home/op/My Files/a', '/home/op/Projects/shop2/a', '/home/op/Projects/sho', '/home/op/Projects/shop@old/a',
      '/home/op/Projects/!private/notes.txt', '/home/op/Projects/(old)/a', '/home/op/Projects/[x]/a', '/home/op/Projects/^/a', '/home/op/Projects/a;b', '/home/op/Projects/{a}/b', '/home/op/Projects/shop|x', '/home/op/Projects/shop"/a',
      '/home/op/Projects/other/a', '/home/op/Ärzte/a', '/home/op/.claude/settings.json', '/home/op/.claude/projects/-home-op/x.jsonl', '/r/a',
    ]) expect(denied(path), path).toBe(true);
  });

  it('names no "." or "..", which Claude Code reads as the directory itself: its searches then find nothing (PAN-8445)', () => {
    const rules = readOnlyWithinRules([...ROOTS, '/home/op/..odd/shop']);
    expect(rules.filter((rule) => /\/\.{1,2}\)$/.test(rule))).toEqual([]);
    expect(rules).toContain('Read(//home/op/.o)');
  });
});

describe('readOnlyWithinRules with names that are not plain ASCII letters', () => {
  it.each([
    ['/home/josé/project', ['/home/josf/a', '/home/josè/a', '/home/jos/a', '/home/josé2/a', '/home/josé/other']],
    ['/home/JOSÉ/project', ['/home/joseph/a']],
    ['/srv/日本/shop', ['/srv/日/a', '/srv/日本語/a', '/srv/中/a']],
    ['/srv/😀/shop', ['/srv/😁/a', '/srv/a/b']],
    ['/srv/[x]/shop', ['/srv/x/a', '/srv/[y]/a', '/srv/[x]/other', '/srv/[x]2/a']],
    ['/srv/a+b (new)/shop', ['/srv/a/x', '/srv/a-b/x', '/srv/a+c/x', '/srv/a+b (old)/x', '/srv/a+b [new)/x']],
  ])('leaves %s readable and nothing beside it', (root, beside) => {
    const rules = readOnlyWithinRules([root]);
    for (const path of [root, `${root}/a.ts`, root.toLowerCase(), root.toUpperCase()]) expect(readDenied(rules, path), path).toBe(false);
    for (const path of beside) expect(readDenied(rules, path), path).toBe(true);
  });
});

describe('the session of a managed bot and the transcripts beside its own (PAN-8188)', () => {
  const PROJECTS = '/home/op/.claude/projects';
  /** The settings of a session `mbot-new` in `cwd`, as its launch writes them. */
  const rulesIn = (cwd: string): string[] => (renderIsolationClaudeSettings(buildDelegatedIsolationPolicy({
    overdeckHome: '/home/op/.overdeck', homeDir: '/home/op', workspace: cwd, workspaces: [cwd], attachmentsDir: '/home/op/.overdeck/conversation-attachments/mbot-new',
    repoRoots: [cwd], gitDirs: [], owner: { kind: 'conversation', id: 'mbot-new' }, herdrSessionsDir: '/home/op/.config/herdr/sessions', tmuxSocketDir: '/tmp/tmux-1000', xdgRuntimeDir: '/run/user/1000',
    allowDocker: false, extraAllowWrite: [], agentCacheDir: '/home/op/.overdeck/agent-caches/conversation/mbot-new', homeSecretPaths: [], overdeckSecretPaths: [], homeAllowReadPaths: [], homeTranscriptPaths: [],
    claudeProjectsDir: PROJECTS, ownClaudeProjectDirs: [claudeProjectDir(cwd, PROJECTS)], projectConfigPaths: [],
  }), '/g', '/p', '/n/node') as unknown as Settings).permissions.deny;

  it.each([
    ["the operator's own conversation in the same project", '/home/op/Projects/shop', '11111111-0000-4000-8000-000000000001'],
    ["another person's chat with the same bot, without a project", `/home/op/.overdeck/managed-bots/mb_${'a'.repeat(32)}`, '22222222-0000-4000-8000-000000000002'],
    ['the session of this chat that an invitation has replaced', '/home/op/Projects/shop', '33333333-0000-4000-8000-000000000003'],
  ])('cannot read %s', (_whose, cwd, session) => {
    const rules = rulesIn(cwd);
    const folder = claudeProjectDir(cwd, PROJECTS);
    for (const path of [folder, `${folder}/${session}.jsonl`, `${folder}/${session}/tool-results/1.txt`, `${folder}/${session}/subagents/a.jsonl`]) expect(readDenied(rules, path), path).toBe(true);
    // What it is there for stays readable.
    for (const path of [`${cwd}/README.md`, '/home/op/.overdeck/conversation-attachments/mbot-new/notes.txt']) expect(readDenied(rules, path), path).toBe(false);
  });
});

describe('renderBashEnvFile defaults (PAN-7023)', () => {
  const run = (env: Record<string, string>) =>
    execFileSync('bash', ['-c', `${renderBashEnvFile({}, { GITHUB_REPOS: "o/r:AB,o/it's:CD" })}\nprintf %s "$GITHUB_REPOS"`], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

  it('sets a setting that is unset and leaves one that is set', () => {
    expect(run({})).toBe("o/r:AB,o/it's:CD");
    expect(run({ GITHUB_REPOS: 'x/y:Z' })).toBe('x/y:Z');
  });
});
