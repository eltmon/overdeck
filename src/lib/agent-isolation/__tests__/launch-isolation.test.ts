/**
 * PAN-5754 WI-6: an isolated launch's launcher script (settings flag, env, unset, root
 * registration, D-15 post-exit prefix) and prepareAgentIsolation's fail-closed paths.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../mcp/agent-token.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../mcp/agent-token.js')>();
  return { ...actual, ensureIsolationToken: vi.fn(actual.ensureIsolationToken) };
});

import { launchWorkspaceEnv } from '../../fleet/owner-restrict.js';
import { generateLauncherScript, type LauncherConfig } from '../../launcher-generator.js';
import { listAccessTokens } from '../../access-tokens.js';
import { agentMcpTokenPathFor, ensureIsolationToken } from '../../mcp/agent-token.js';
import { prepareAgentLaunchAccess, type OverdeckMcpLaunchOwner } from '../../mcp/agent-injection.js';
import { prepareAgentIsolation } from '../launch.js';
import { CLAUDE_SANDBOX_MANDATORY_DENY_NAMES } from '../mount-point-exclude.js';
import { buildIsolationPolicy } from '../policy.js';
import { resolveIsolationPolicyInput } from '../policy-input.js';
import { isolationLauncherLines, isolationSettingsArg, type LaunchIsolation } from '../launcher-lines.js';
import { wrapCommandWithIsolation } from '../runtime-launch.js';
import { socatPathEntry } from '../../isolation-prereqs/socat.js';
import { readExcludeBlock } from '../../git/worktree-exclude.js';
import { filterUncommittedPorcelainLines } from '../../work/done-preflight.js';
import { homeOutsideTmp, installManagedSocat, removeDir, SOCAT_BYTES, socatDeps, trustedBinDir, writeBinaries } from './sandbox-fixtures.js';
import { setSandboxFinderForTests } from '../prerequisites.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../projects.js';

/** The Overdeck home: outside /tmp, which the policy lets the agent write (see sandbox-fixtures.ts). */
let home: string;
/** The agent's workspace, a root it can write. */
let workspace: string;
/** bwrap and socat stand-ins in a directory the agent cannot write. */
let trusted: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = homeOutsideTmp();
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-workspace-')));
  trusted = trustedBinDir(['bwrap', 'socat']);
  process.env.OVERDECK_HOME = home;
  // These tests exercise the real sandbox binary lookup (tests/setup.ts stubs it for everything else).
  setSandboxFinderForTests(null);
});

afterEach(() => {
  vi.mocked(ensureIsolationToken).mockReset();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  for (const dir of [home, workspace, trusted]) removeDir(dir);
});

const ISOLATION: LaunchIsolation = {
  settingsFile: '/h/isolation/agent/agent-pan-1/claude-settings.json',
  env: { OVERDECK_AGENT_TOKEN_FILE: '/h/agent-tokens/agent/agent-pan-1/mcp-token', OVERDECK_ISOLATED: '1' },
  unsetEnv: ['OVERDECK_INTERNAL_TOKEN'],
  mkdirs: ['/tmp/tmux-1000'],
  rootFile: '/h/isolation/roots/agent-pan-1.json',
};

const WORK: LauncherConfig = { role: 'work', workingDir: '/workspace/project', baseCommand: 'claude', sessionId: 'sess-1' };

describe('generateLauncherScript with isolation (PAN-5754 WI-6)', () => {
  it('adds --settings, the exports, the unset and the root registration before cd', () => {
    const script = generateLauncherScript({ ...WORK, isolation: ISOLATION });
    expect(script).toContain(`PAN_ISO_SETTINGS='${ISOLATION.settingsFile}'`);
    expect(script.split('\n').find((line) => line.includes('--session-id'))).toContain('--settings "$PAN_ISO_SETTINGS" --setting-sources user');
    expect(script).toContain(`export OVERDECK_AGENT_TOKEN_FILE='${ISOLATION.env.OVERDECK_AGENT_TOKEN_FILE}'`);
    expect(script).toContain('unset OVERDECK_INTERNAL_TOKEN');
    expect(script).toContain("mkdir -p -m 700 '/tmp/tmux-1000'");
    expect(script).toContain(ISOLATION.rootFile);
    expect(script.indexOf('unset OVERDECK_INTERNAL_TOKEN')).toBeLessThan(script.indexOf("cd -- '/workspace/project'"));
  });

  it('adds --settings to a conversation-mode claude command too', () => {
    const script = generateLauncherScript({ ...WORK, spawnMode: 'conversation', isolation: ISOLATION });
    expect(script).toContain('--settings "$PAN_ISO_SETTINGS" --setting-sources user');
  });

  it('leaves a launch without isolation unchanged', () => {
    const plain = generateLauncherScript(WORK);
    expect(generateLauncherScript({ ...WORK, isolation: undefined })).toBe(plain);
    expect(plain).not.toContain("--settings '");
    expect(plain).not.toContain('--setting-sources');
    expect(plain).not.toContain('OVERDECK_AGENT_TOKEN_FILE');
    expect(plain).not.toContain('isolation/roots');
  });

  it('keeps the operator credential for the review sub-role post-exit pan calls (D-15)', () => {
    const script = generateLauncherScript({
      ...WORK,
      role: 'review',
      isolation: ISOLATION,
      reviewSignal: {
        agentId: 'agent-pan-1-review-security',
        synthesisAgentId: 'agent-pan-1-review',
        subRole: 'security',
        outputPath: '/tmp/review.md',
        signalMarkerPath: '/tmp/signaled',
        launcherPidPath: '/tmp/pid',
        timeoutSeconds: 1800,
      },
    });
    const tellLines = script.split('\n').filter((line) => line.includes(" tell 'agent-pan-1-review'"));
    expect(tellLines).toHaveLength(3);
    for (const line of tellLines) expect(line.trimStart().startsWith('env -u OVERDECK_AGENT_TOKEN_FILE pan tell')).toBe(true);
    expect(script).toContain('if env -u OVERDECK_AGENT_TOKEN_FILE pan admin agents exited');
    expect(script).not.toMatch(/if pan admin agents exited/);
  });
});

describe('skill settings merge (PAN-5754 WI-6)', () => {
  function runLines(skillSettings: string): { stdout: string; merged: string } {
    const dir = join(home, 'isolation', 'agent', 'agent-pan-1');
    mkdirSync(dir, { recursive: true });
    const settingsFile = join(dir, 'claude-settings.json');
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true }, permissions: { deny: ['Read(//h/internal-token)'] } }));
    const lines = isolationLauncherLines({ ...ISOLATION, settingsFile, mkdirs: [], rootFile: join(home, 'roots', 'a.json') });
    const script = [...lines, `echo "ARG:${isolationSettingsArg({ ...ISOLATION, settingsFile })}" "SKILL:$PAN_SKILL_SETTINGS"`].join('\n');
    const result = spawnSync('bash', ['-c', script], { env: { ...process.env, PAN_SKILL_SETTINGS: skillSettings }, encoding: 'utf8' });
    const mergedFile = join(dir, 'claude-settings.merged.json');
    return { stdout: result.stdout, merged: existsSync(mergedFile) ? readFileSync(mergedFile, 'utf8') : '' };
  }

  it('folds skill override settings into one settings file and keeps the sandbox', () => {
    const { stdout, merged } = runLines(JSON.stringify({
      skillOverrides: { x: 'off' },
      permissions: { deny: ['Bash(rm:*)'], allow: ['Bash(*)'] },
      sandbox: { enabled: false, excludedCommands: ['cat'], filesystem: { allowWrite: ['/'] } },
    }));
    expect(stdout).toContain('claude-settings.merged.json');
    expect(stdout).toContain('SKILL:\n');
    expect(JSON.parse(merged)).toEqual({
      skillOverrides: { x: 'off' },
      permissions: { deny: ['Bash(rm:*)', 'Read(//h/internal-token)'] },
      sandbox: { enabled: true },
    });
  });

  it("keeps a role's name-only skills and denied MCP servers, with the same sandbox (PAN-7457)", () => {
    const role = {
      skillOverrides: { docx: 'name-only', x: 'off' },
      deniedMcpServers: [{ serverUrl: 'https://mcp.linear.app/*' }],
    };
    const withRole = JSON.parse(runLines(JSON.stringify(role)).merged);
    const withoutRole = JSON.parse(runLines(JSON.stringify({ skillOverrides: { x: 'off' } })).merged);
    expect(withRole).toEqual({ ...withoutRole, ...role });
    expect(withRole.sandbox).toEqual({ enabled: true });
  });

  it('keeps the isolation settings alone when the skill JSON cannot merge', () => {
    const { stdout } = runLines('{not json');
    expect(stdout).toContain(`ARG: --settings ${join(home, 'isolation', 'agent', 'agent-pan-1', 'claude-settings.json')} --setting-sources user`);
  });
});

describe('wrapCommandWithIsolation (PAN-5754 WI-29)', () => {
  it('runs a command that starts with a variable assignment, after the isolation lines', () => {
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'fake-codex'), '#!/bin/sh\necho "ran CODEX_HOME=$CODEX_HOME token=$OVERDECK_AGENT_TOKEN_FILE internal=${OVERDECK_INTERNAL_TOKEN:-unset} args=$*"\n', { mode: 0o755 });
    const command = wrapCommandWithIsolation(`CODEX_HOME='/x y' '${join(bin, 'fake-codex')}' exec -s 'workspace-write'`, { ...ISOLATION, settingsFile: undefined, mkdirs: [], rootFile: join(home, 'roots', 'a.json') });
    const result = spawnSync('bash', ['-c', command], { env: { ...process.env, OVERDECK_INTERNAL_TOKEN: 'secret' }, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`ran CODEX_HOME=/x y token=${ISOLATION.env.OVERDECK_AGENT_TOKEN_FILE} internal=unset args=exec -s workspace-write`);
  });
});

describe('files created before launch (PAN-5754)', () => {
  it('creates a missing placeholder, and never overwrites a file or follows a symlink at the path', () => {
    const missing = join(home, 'wt', 'commondir');
    const existing = join(home, 'wt', 'kept');
    const linked = join(home, 'wt', 'linked');
    const linkTarget = join(home, 'elsewhere');
    mkdirSync(join(home, 'wt'), { recursive: true });
    writeFileSync(existing, 'keep');
    symlinkSync(linkTarget, linked);
    const touchFiles = [{ path: missing, content: '.' }, { path: existing, content: '.' }, { path: linked, content: '.' }];
    const lines = isolationLauncherLines({ ...ISOLATION, settingsFile: undefined, mkdirs: [], touchFiles, rootFile: join(home, 'roots', 'a.json') });
    const result = spawnSync('bash', ['-c', lines.join('\n')], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(readFileSync(missing, 'utf8')).toBe('.');
    expect(readFileSync(existing, 'utf8')).toBe('keep');
    expect(existsSync(linkTarget)).toBe(false);
  });

  it('leaves git working the same in the primary checkout and its worktrees with the commondir placeholder', async () => {
    const repo = join(home, 'repo');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', join(home, 'wt-a'), '-b', 'feat');
    const before = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout;

    const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, join(home, 'wt-a'), {}));
    const lines = isolationLauncherLines({ ...ISOLATION, settingsFile: undefined, mkdirs: [], touchFiles: policy.createBeforeLaunch, rootFile: join(home, 'roots', 'a.json') });
    expect(spawnSync('bash', ['-c', lines.join('\n')], { encoding: 'utf8' }).status).toBe(0);
    expect(readFileSync(join(repo, '.git', 'commondir'), 'utf8')).toBe('.');
    expect(existsSync(join(repo, '.git', 'shallow'))).toBe(false);
    // Nothing is created for rerere: a repo without rr-cache stays without one.
    expect(policy.mkdirBeforeLaunch.some((dir) => dir.startsWith(repo))).toBe(false);
    expect(existsSync(join(repo, '.git', 'rr-cache'))).toBe(false);

    for (const cwd of [repo, join(home, 'wt-a')]) {
      for (const args of [['status', '--short'], ['branch'], ['worktree', 'list'], ['log', '--all', '--oneline']]) {
        expect(git(cwd, ...args).status, `${cwd}: git ${args.join(' ')}`).toBe(0);
      }
    }
    expect(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout).toBe(before);
    expect(git(repo, 'rev-parse', '--is-shallow-repository').stdout.trim()).toBe('false');
    expect(git(repo, 'worktree', 'add', '-q', join(home, 'wt-b'), '-b', 'feat-b').status).toBe(0);
    expect(git(join(home, 'wt-b'), 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout).toBe(before);
  });
});

function owner(overrides: Partial<OverdeckMcpLaunchOwner> = {}): OverdeckMcpLaunchOwner {
  return { agentId: 'agent-pan-1', agentKind: 'agent', role: 'work', harness: 'claude-code', cwd: workspace, ...overrides };
}

/** bwrap and socat on PATH; Overdeck's socat cannot be downloaded, so the PATH socat is used. */
const present = () => ({ platform: 'linux' as const, searchPath: trusted, socat: socatDeps(home), config: {} });

describe('prepareAgentIsolation (PAN-5754 WI-6)', () => {
  it('returns {} for a conversation, the Flywheel, and when the switch is off', async () => {
    expect(await prepareAgentIsolation(owner({ role: 'conversation', agentKind: 'conversation', agentId: 'c1' }), present())).toEqual({});
    expect(await prepareAgentIsolation(owner({ role: 'flywheel' }), present())).toEqual({});
    expect(await prepareAgentIsolation(owner(), { ...present(), config: { agents: { isolation: { enabled: false } } } })).toEqual({});
  });

  it('refuses a Linux claude-code launch when socat is missing, before any mint, and points at pan install', async () => {
    const bwrapOnly = realpathSync(trustedBinDir(['bwrap']));
    try {
      await expect(prepareAgentIsolation(owner(), { ...present(), searchPath: bwrapOnly }))
        .rejects.toThrow(/missing: socat; Could not download socat .*\)\. Run pan install to set it up, or set agents\.isolation\.enabled: false/);
      expect(ensureIsolationToken).not.toHaveBeenCalled();
    } finally {
      removeDir(bwrapOnly);
    }
  });

  it('rejects when the token mint fails and writes no settings file', async () => {
    vi.mocked(ensureIsolationToken).mockRejectedValueOnce(new Error('agent isolation: token mint failed for agent-pan-1: boom'));
    await expect(prepareAgentIsolation(owner(), present())).rejects.toThrow('agent isolation: token mint failed for agent-pan-1');
    expect(existsSync(join(home, 'isolation', 'agent', 'agent-pan-1', 'claude-settings.json'))).toBe(false);
  });

  it('builds the launch isolation for a work agent', async () => {
    const { isolation } = await prepareAgentIsolation(owner(), present());
    expect(isolation?.settingsFile).toBe(join(home, 'isolation', 'agent', 'agent-pan-1', 'claude-settings.json'));
    expect(existsSync(isolation!.settingsFile!)).toBe(true);
    const cache = join(home, 'agent-caches', 'agent', 'agent-pan-1');
    const bashEnvFile = join(home, 'isolation', 'agent', 'agent-pan-1', 'bash-env.sh');
    expect(isolation?.env).toEqual({
      OVERDECK_AGENT_TOKEN_FILE: join(home, 'agent-tokens', 'agent', 'agent-pan-1', 'mcp-token'),
      OVERDECK_DASHBOARD_SOCKET: join(home, 'agent-api', 'dashboard.sock'),
      OVERDECK_ISOLATED: '1',
      NODE_USE_ENV_PROXY: '1',
      // Sandboxed Bash sources this file; hooks and MCP servers, outside the sandbox, never see it.
      CLAUDE_ENV_FILE: bashEnvFile,
    });
    // Package managers in the sandbox write a private cache; the shared ones are read-only there.
    const sourced = spawnSync('bash', ['-c', `. '${bashEnvFile}'; env`], { encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout;
    // The agent's git runs with rerere off (it never writes rr-cache), after the entries already set,
    // and sourcing the file again adds nothing.
    const gitConfig = spawnSync('bash', ['-c', `. '${bashEnvFile}'; . '${bashEnvFile}'; echo "$GIT_CONFIG_COUNT"; git config --get rerere.enabled; git config --get safe.directory`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '/x' },
    }).stdout;
    expect(gitConfig.split('\n').slice(0, 3)).toEqual(['2', 'false', '/x']);
    // An entry that already turns rerere on is overridden, not kept.
    const overridden = spawnSync('bash', ['-c', `. '${bashEnvFile}'; echo "$GIT_CONFIG_COUNT"; git config --get rerere.enabled`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'rerere.enabled', GIT_CONFIG_VALUE_0: 'true' },
    }).stdout;
    expect(overridden.split('\n').slice(0, 2)).toEqual(['1', 'false']);
    for (const [key, sub] of [
      ['XDG_CACHE_HOME', 'xdg'], ['BUN_INSTALL_CACHE_DIR', 'bun'], ['npm_config_cache', 'npm'], ['npm_config_store_dir', 'pnpm-store'],
      ['YARN_CACHE_FOLDER', 'yarn'], ['GRADLE_USER_HOME', 'gradle'], ['CARGO_HOME', 'cargo'], ['GOPATH', 'go'], ['GOCACHE', 'go-build'],
      ['UV_CACHE_DIR', 'uv'], ['PUPPETEER_CACHE_DIR', 'puppeteer'], ['COREPACK_HOME', 'corepack'],
    ]) {
      expect(sourced).toContain(`${key}=${join(cache, sub!)}\n`);
    }
    expect(isolation?.mkdirs).toContain(cache);
    expect(isolation?.unsetEnv).toEqual(['OVERDECK_INTERNAL_TOKEN', 'OVERDECK_EVENTS_TOKEN']);
    expect(isolation?.rootFile).toBe(join(home, 'isolation', 'roots', 'agent-pan-1.json'));
  });

  describe('with a ~/.overdeck.env and other conversations (PAN-7023)', () => {
    const secret = ['env', 'file', 'marker'].join('-');
    const originalUserHome = process.env.HOME;
    let userHome: string;

    beforeEach(() => {
      userHome = homeOutsideTmp();
      process.env.HOME = userHome;
      mkdirSync(join(userHome, '.claude', 'projects', '-other'), { recursive: true });
      writeFileSync(join(userHome, '.overdeck.env'), `GITHUB_REPOS=not/ours:NO\nGITHUB_TOKEN=${secret}\n`);
      writeFileSync(join(home, '.overdeck.env'), `GITHUB_REPOS=o/r:AB\nSHADOW_MODE=true\nLINEAR_API_KEY=${secret}\nGITHUB_TOKEN=${secret}\nOVERDECK_EVENTS_TOKEN=${secret}\n`);
    });

    afterEach(() => {
      if (originalUserHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalUserHome;
      removeDir(userHome);
    });

    it('denies both to an isolated launch, and hands over only the settings pan needs, by name', async () => {
      const { isolation } = await prepareAgentIsolation(owner(), present());
      const text = readFileSync(isolation!.settingsFile!, 'utf8');
      const settings = JSON.parse(text) as { sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } }; permissions: { deny: string[] } };
      expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([join(userHome, '.overdeck.env'), join(home, '.overdeck.env'), join(userHome, '.claude', 'projects')]));
      expect(settings.sandbox.filesystem.allowRead).toContain(join(userHome, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9-]/g, '-')));
      for (const root of [userHome, home]) expect(settings.permissions.deny).toContain(`Read(/${join(root, '.overdeck.env')})`);

      const bashEnv = isolation!.env.CLAUDE_ENV_FILE!;
      const sourced = spawnSync('bash', ['-c', `. '${bashEnv}'; printf '%s|%s|%s' "$GITHUB_REPOS" "$SHADOW_MODE" "$LINEAR_API_KEY$GITHUB_TOKEN$OVERDECK_EVENTS_TOKEN"`], { encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout;
      expect(sourced).toBe('o/r:AB|true|');
      for (const written of [text, readFileSync(bashEnv, 'utf8'), generateLauncherScript({ ...WORK, isolation })]) expect(written).not.toContain(secret);
    });

    it('changes nothing for a launch that is not isolated', async () => {
      const off = { ...present(), config: { agents: { isolation: { enabled: false } } } };
      const launches = [
        await prepareAgentIsolation(owner({ role: 'conversation', agentKind: 'conversation', agentId: 'c1' }), present()),
        await prepareAgentIsolation(owner(), off),
      ];
      for (const launch of launches) {
        expect(launch).toEqual({});
        const script = generateLauncherScript({ ...WORK, ...launch });
        expect(script).toBe(generateLauncherScript(WORK));
        expect(script).not.toContain('OVERDECK_EVENTS_TOKEN');
      }
      expect(existsSync(join(home, 'isolation', 'agent', 'agent-pan-1'))).toBe(false);
      expect(existsSync(join(home, 'isolation', 'conversation', 'c1'))).toBe(false);
    });
  });

  it('refuses a launch, before any mint, when the shared git dir holds a commondir that is not the placeholder', async () => {
    const repo = join(home, 'repo');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');
    const commondir = join(repo, '.git', 'commondir');

    for (const plant of [
      () => writeFileSync(commondir, '/elsewhere'),
      () => writeFileSync(commondir, join(home, 'no-such-git-dir')),
      () => symlinkSync(join(home, 'elsewhere'), commondir),
      () => mkdirSync(commondir),
    ]) {
      rmSync(commondir, { recursive: true, force: true });
      plant();
      await expect(prepareAgentIsolation(owner({ cwd: wt }), present())).rejects.toThrow(/launch refused: .*commondir/);
      expect(ensureIsolationToken).not.toHaveBeenCalled();
    }

    for (const placeholder of ['.', '.\n']) {
      rmSync(commondir, { recursive: true, force: true });
      writeFileSync(commondir, placeholder);
      await expect(prepareAgentIsolation(owner({ cwd: wt }), present())).resolves.toHaveProperty('isolation');
    }
  });

  it('mints no token at all for a launch refused for its commondir (prepareAgentLaunchAccess)', async () => {
    const repo = join(home, 'repo');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');
    writeFileSync(join(repo, '.git', 'commondir'), '/elsewhere');

    await expect(prepareAgentLaunchAccess(owner({ cwd: wt }))).rejects.toThrow(/launch refused: .*commondir/);
    expect(existsSync(agentMcpTokenPathFor({ agentId: 'agent-pan-1', agentKind: 'agent' }))).toBe(false);
    expect((await listAccessTokens()).filter((record) => record.agentId === 'agent-pan-1')).toEqual([]);
  });

  it('writes no settings file for a codex launch and skips the sandbox check', async () => {
    const { isolation } = await prepareAgentIsolation(owner({ harness: 'codex' }), { ...present(), searchPath: '' });
    expect(isolation?.settingsFile).toBeUndefined();
    expect(isolation?.pathPrepend).toBeUndefined();
    expect(isolation?.env.OVERDECK_ISOLATED).toBe('1');
    expect(isolation?.env.CLAUDE_ENV_FILE).toBeUndefined();
    expect(isolation?.touchFiles).toBeUndefined();
  });

  it('hides the sandbox mount-point placeholders from git for a claude-code work agent (PAN-6162)', async () => {
    const repo = join(home, 'mount-repo');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'mount-wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');

    await prepareAgentIsolation(owner({ cwd: wt }), present());

    for (const name of CLAUDE_SANDBOX_MANDATORY_DENY_NAMES) {
      writeFileSync(join(wt, name), '');
      chmodSync(join(wt, name), 0o444);
    }
    const porcelain = git(wt, 'status', '--porcelain', '-uall').stdout;
    expect(filterUncommittedPorcelainLines(porcelain)).toEqual([]);
    expect(await readExcludeBlock(wt, 'isolation')).toContain('/.bashrc');
  });

  it('honors an injected non-Linux platform and writes no isolation block (PAN-6162)', async () => {
    const repo = join(home, 'mount-repo-platform');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'mount-wt-platform');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');

    await prepareAgentIsolation(owner({ cwd: wt }), { ...present(), platform: 'darwin' });

    expect(await readExcludeBlock(wt, 'isolation')).toBeNull();
  });

  it('clears the isolation block at the next non-isolated launch in the same workspace (PAN-6162)', async () => {
    const repo = join(home, 'mount-repo-clear');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'mount-wt-clear');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');

    await prepareAgentIsolation(owner({ cwd: wt }), present());
    expect(await readExcludeBlock(wt, 'isolation')).not.toBeNull();

    expect(await prepareAgentIsolation(owner({ cwd: wt, role: 'flywheel' }), present())).toEqual({});

    expect(await readExcludeBlock(wt, 'isolation')).toBeNull();
  });

  it('writes no isolation block for a codex launch (PAN-6162)', async () => {
    const repo = join(home, 'mount-repo-codex');
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(home, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(home, 'mount-wt-codex');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');

    await prepareAgentIsolation(owner({ cwd: wt, harness: 'codex' }), { ...present(), searchPath: '' });

    expect(await readExcludeBlock(wt, 'isolation')).toBeNull();
  });

  it('logs no sandbox-mount-points warning for a work agent whose workspace is not a repository (PAN-6162)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(prepareAgentIsolation(owner(), present())).resolves.toHaveProperty('isolation');
      expect(warn.mock.calls.some(([message]) => typeof message === 'string' && message.includes('sandbox mount points'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the sandbox binaries an isolated Claude Code launch runs (PAN-6073)', () => {
  /** Run the launcher's isolation lines in bash with `path`, then report where socat and bwrap resolve. */
  function resolvedAfterLauncher(isolation: LaunchIsolation, path: string): { socat: string; bwrap: string; path: string } {
    const script = [...isolationLauncherLines(isolation), 'command -v socat', 'command -v bwrap', 'readlink -f "$(command -v bwrap)"', 'printf "%s\\n" "$PATH"'].join('\n');
    const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: path, HOME: home } });
    expect(result.status, result.stderr).toBe(0);
    const [socat, , bwrap, finalPath] = result.stdout.trim().split('\n');
    return { socat: socat!, bwrap: bwrap!, path: finalPath! };
  }

  it("puts Overdeck's verified socat and the usable bwrap ahead of copies the agent could plant earlier on PATH", async () => {
    const managed = installManagedSocat(home);
    // A bin dir the agent can write, early on PATH, holding its own socat and bwrap.
    const planted = join(workspace, 'node_modules', '.bin');
    writeBinaries(planted, ['socat', 'bwrap'], 'planted');
    const { isolation } = await prepareAgentIsolation(owner(), { ...present(), searchPath: `${planted}:${trusted}` });
    const sandboxBin = join(home, 'isolation', 'agent', 'agent-pan-1', 'sandbox-bin');
    expect(isolation?.pathPrepend).toEqual([sandboxBin, socatPathEntry(home)]);
    const resolved = resolvedAfterLauncher(isolation!, `${planted}:${trusted}:/usr/bin:/bin`);
    expect(resolved).toEqual({ socat: managed, bwrap: join(trusted, 'bwrap'), path: `${sandboxBin}:${socatPathEntry(home)}:${trusted}:/usr/bin:/bin` });
  });

  it("prepends no socat directory when Overdeck's copy is not verified, and uses a usable socat from PATH instead", async () => {
    // A file at the managed path that does not match its pin is never used.
    mkdirSync(socatPathEntry(home), { recursive: true });
    writeFileSync(join(socatPathEntry(home), 'socat'), '#!/bin/sh\necho tampered\n', { mode: 0o755 });
    const { isolation } = await prepareAgentIsolation(owner(), present());
    const sandboxBin = join(home, 'isolation', 'agent', 'agent-pan-1', 'sandbox-bin');
    expect(isolation?.pathPrepend).toEqual([sandboxBin]);
    const resolved = resolvedAfterLauncher(isolation!, `${socatPathEntry(home)}:/usr/bin:/bin`);
    expect(resolved.socat).toBe(join(sandboxBin, 'socat'));
    expect(resolved.path.split(':')[0]).toBe(sandboxBin);
    expect(realpathSync(resolved.socat)).toBe(join(trusted, 'socat'));
  });

  it("installs Overdeck's socat at launch when it is missing, then uses it", async () => {
    const { isolation } = await prepareAgentIsolation(owner(), { ...present(), socat: socatDeps(home, SOCAT_BYTES) });
    expect(readFileSync(join(socatPathEntry(home), 'socat'))).toEqual(Buffer.from(SOCAT_BYTES));
    expect(isolation?.pathPrepend?.at(-1)).toBe(socatPathEntry(home));
  });

  it('keeps both prepended directories outside every directory an isolated agent can write', async () => {
    const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, workspace, {}));
    for (const entry of [socatPathEntry(home), join(home, 'isolation', 'agent', 'agent-pan-1', 'sandbox-bin')]) {
      expect(policy.allowWrite.filter((root) => entry === root || entry.startsWith(`${root}/`)), entry).toEqual([]);
    }
  });

  it('refuses the launch, before any mint, when the Overdeck home is inside a root the agent can write', async () => {
    // The workspace is the Overdeck home: Overdeck's socat directory is then agent-writable ...
    installManagedSocat(home);
    await expect(prepareAgentIsolation(owner({ cwd: home }), present()))
      .rejects.toThrow(/missing: socat; Overdeck's socat: .* is in a directory an isolated agent can write\)\. Run pan install/);
    // ... and so is the directory that would hold the bwrap link.
    removeDir(socatPathEntry(home));
    await expect(prepareAgentIsolation(owner({ cwd: home }), present()))
      .rejects.toThrow(/sandbox binary directory refused \(.*sandbox-bin is in a directory an isolated agent can write\)/);
    expect(ensureIsolationToken).not.toHaveBeenCalled();
  });

  it('mints no token at all, MCP token included, for a launch refused for its sandbox binaries (prepareAgentLaunchAccess)', async () => {
    setSandboxFinderForTests(async () => ({ managedSocatDir: null, linked: {}, missing: ['socat'], notes: [], guardNode: { path: process.execPath } }));
    await expect(prepareAgentLaunchAccess(owner())).rejects.toThrow(/Claude Code sandbox unavailable \(missing: socat\)/);
    expect(existsSync(agentMcpTokenPathFor({ agentId: 'agent-pan-1', agentKind: 'agent' }))).toBe(false);
    expect((await listAccessTokens()).filter((record) => record.agentId === 'agent-pan-1')).toEqual([]);
  });

  it('runs the PATH filter before any other launcher command', () => {
    const planted = join(workspace, 'bin');
    const marker = join(workspace, 'ran');
    writeBinaries(planted, []);
    for (const name of ['mkdir', 'node', 'cat', 'awk', 'mv', 'printf']) {
      writeFileSync(join(planted, name), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    const isolation: LaunchIsolation = { ...ISOLATION, rootFile: join(home, 'roots', 'a.json'), mkdirs: [join(home, 'm')], pathFilterRoots: [workspace] };
    const script = generateLauncherScript({ ...WORK, workingDir: workspace, isolation, baseCommand: 'true' });
    expect(script.split('\n')[1]).toBe(isolationLauncherLines(isolation)[0]);
    const lines = [...isolationLauncherLines(isolation), 'printf "%s" "$PATH"'].join('\n');
    const result = spawnSync('/bin/bash', ['-c', lines], { encoding: 'utf8', env: { PATH: `${planted}:/usr/bin:/bin`, HOME: home } });
    expect(result.stdout).toBe('/usr/bin:/bin');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('the workspace .env of an isolated launch (PAN-5754)', () => {
  let project: string;
  let projectsBefore: string | null;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-env-project-')));
    mkdirSync(join(project, 'workspaces', 'feature-x'), { recursive: true });
    writeFileSync(join(project, 'workspaces', 'feature-x', '.env'), [
      'NODE_OPTIONS=--require /planted.js', 'LD_PRELOAD=/planted.so', 'BASH_ENV=/planted.sh', 'PERL5OPT=-Mplanted', 'DBT_TARGET=dev', '',
    ].join('\n'));
    projectsBefore = existsSync(PROJECTS_CONFIG_FILE) ? readFileSync(PROJECTS_CONFIG_FILE, 'utf8') : null;
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  envp:\n    name: envp\n    path: ${project}\n    issue_prefix: ENVP\n    workspace:\n      env:\n        load: true\n`);
    invalidateProjectsConfigCache();
  });

  afterEach(() => {
    if (projectsBefore === null) rmSync(PROJECTS_CONFIG_FILE, { force: true });
    else writeFileSync(PROJECTS_CONFIG_FILE, projectsBefore);
    invalidateProjectsConfigCache();
    removeDir(project);
  });

  const exportsOf = (script: string) => script.split('\n').filter((line) => /^export (NODE_OPTIONS|LD_PRELOAD|BASH_ENV|PERL5OPT|DBT_TARGET)=/.test(line));

  it('is exported by an unisolated launcher, and never by an isolated one', async () => {
    const workingDir = join(project, 'workspaces', 'feature-x');
    const workspaceEnv = await launchWorkspaceEnv(workingDir);
    expect(exportsOf(generateLauncherScript({ ...WORK, workingDir, workspaceEnv }))).toHaveLength(5);
    expect(exportsOf(generateLauncherScript({ ...WORK, workingDir, workspaceEnv, isolation: ISOLATION }))).toEqual([]);
  });

  it("reaches only the Claude Code agent's sandboxed Bash, through CLAUDE_ENV_FILE", async () => {
    const workingDir = join(project, 'workspaces', 'feature-x');
    const { isolation } = await prepareAgentIsolation(owner({ cwd: workingDir }), present());
    for (const key of ['NODE_OPTIONS', 'LD_PRELOAD', 'BASH_ENV', 'PERL5OPT', 'DBT_TARGET']) expect(isolation!.env).not.toHaveProperty(key);
    const sourced = spawnSync('/bin/bash', ['-c', `. '${isolation!.env.CLAUDE_ENV_FILE}'; printf '%s|%s\\n' "$DBT_TARGET" "$NODE_OPTIONS"`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout;
    expect(sourced).toBe('dev|--require /planted.js\n');
    expect(exportsOf(generateLauncherScript({ ...WORK, workingDir, workspaceEnv: await launchWorkspaceEnv(workingDir), isolation }))).toEqual([]);
  });
});
