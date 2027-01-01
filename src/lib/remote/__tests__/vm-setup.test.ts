import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';
import { BYPASS_PERMISSION_MODE } from '../../claude-permissions.js';
import type { ExecResult } from '../interface.js';

const h = vi.hoisted(() => ({
  home: '',
  hostCommands: [] as string[],
  ghCalls: [] as Array<{ args: string[]; opts: Record<string, unknown> }>,
  ghToken: 'test-github-token',
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => h.home };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    exec: (command: string, _opts: unknown, cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void) => {
      h.hostCommands.push(command);
      cb(new Error(`unexpected host command: ${command}`));
    },
  };
});

// PAN-6698: `gh auth token` goes through the metered door, not a shell string.
vi.mock('../../github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../github-quota/run-gh.js')>()),
  runGh: async (args: string[], opts: Record<string, unknown>) => {
    h.ghCalls.push({ args, opts });
    return { stdout: `${h.ghToken}\n` };
  },
}));

vi.mock('../../claude-permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../claude-permissions.js')>();
  return { ...actual, buildClaudeUserSettings: () => ({ theme: 'dark', permissions: { defaultMode: 'default' } }) };
});

const {
  configureClaudeCode,
  copySkillsToVm,
  syncAllCredentials,
  syncClaudeCredentials,
  syncGitHubAuth,
  syncGitLabAuth,
} = await import('../vm-setup.js');

function recorder(exitCode = 0) {
  const commands: string[] = [];
  const run = vi.fn(async (command: string): Promise<ExecResult> => {
    commands.push(command);
    return { stdout: '', stderr: '', exitCode };
  });
  return { run, commands };
}

const b64 = (s: string) => Buffer.from(s).toString('base64');
const decodeEcho = (command: string) => Buffer.from(/echo '([^']+)'/.exec(command)![1], 'base64').toString('utf8');

beforeEach(() => {
  h.home = mkdtempSync(join(tmpdir(), 'vm-setup-test-'));
  h.hostCommands = [];
  h.ghCalls = [];
});

afterEach(() => {
  rmSync(h.home, { recursive: true, force: true });
});

describe('syncClaudeCredentials', () => {
  it('writes the local credentials file to ~/.claude/.credentials.json on the VM', async () => {
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    writeFileSync(join(h.home, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}\n');
    const { run, commands } = recorder();

    expect(await syncClaudeCredentials(run)).toBe(true);
    expect(commands).toEqual([
      `mkdir -p ~/.claude && echo '${b64('{"claudeAiOauth":{}}')}' | base64 -d > ~/.claude/.credentials.json`,
    ]);
  });

  it('returns false and runs nothing when no credentials exist', async () => {
    const { run, commands } = recorder();
    expect(await syncClaudeCredentials(run)).toBe(false);
    expect(commands).toEqual([]);
  });
});

describe('syncGitHubAuth', () => {
  it('logs gh in on the VM with the host token, base64-encoded inside the command', async () => {
    const { run, commands } = recorder();

    expect(await syncGitHubAuth(run)).toBe(true);
    expect(h.hostCommands).toEqual([]);
    expect(h.ghCalls.map((call) => call.args)).toEqual([['auth', 'token']]);
    expect(h.ghCalls[0].opts).toMatchObject({ caller: 'cli', timeout: 10000 });
    // The token read calls no GitHub API, so the ledger records it at cost 0.
    expect((h.ghCalls[0].opts.onSuccess as () => unknown)()).toEqual({ cost: 0, estimated: false });
    expect(commands).toEqual([`echo '${b64(h.ghToken)}' | base64 -d | gh auth login --with-token && gh auth setup-git`]);
    expect(commands[0]).not.toContain(h.ghToken);
  });

  it('reports failure when the VM command exits non-zero', async () => {
    const { run } = recorder(1);
    expect(await syncGitHubAuth(run)).toBe(false);
  });
});

describe('syncGitLabAuth', () => {
  it('copies the glab config when present', async () => {
    mkdirSync(join(h.home, '.config', 'glab-cli'), { recursive: true });
    writeFileSync(join(h.home, '.config', 'glab-cli', 'config.yml'), 'hosts: {}\n');
    const { run, commands } = recorder();

    expect(await syncGitLabAuth(run)).toBe(true);
    expect(commands).toEqual([
      `mkdir -p ~/.config/glab-cli && echo '${b64('hosts: {}\n')}' | base64 -d > ~/.config/glab-cli/config.yml`,
    ]);
  });

  it('returns false without a glab config', async () => {
    const { run, commands } = recorder();
    expect(await syncGitLabAuth(run)).toBe(false);
    expect(commands).toEqual([]);
  });
});

describe('syncAllCredentials', () => {
  it('syncs Claude and GitHub and reports each result', async () => {
    const { run } = recorder();
    expect(await syncAllCredentials(run)).toEqual({ claude: false, github: true });
  });
});

describe('a vendor whose write access has one owner (PAN-8213)', () => {
  it('sends no sign-in for it to the VM, and sends the others', async () => {
    const odb = setupOverdeckTestDb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mkdirSync(join(h.home, '.config', 'glab-cli'), { recursive: true });
      writeFileSync(join(h.home, '.config', 'glab-cli', 'config.yml'), 'hosts: {}\n');
      ownVendorForTest();
      const { run, commands } = recorder();
      expect(await syncAllCredentials(run)).toMatchObject({ github: false });
      expect([h.ghCalls, commands]).toEqual([[], []]);
      expect(await syncGitLabAuth(run)).toBe(true);
      ownVendorForTest('gitlab');
      expect(await syncGitLabAuth(run)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      teardownOverdeckTestDb(odb);
    }
  });
});

describe('configureClaudeCode', () => {
  it('runs mkdir, the onboarding script and the settings write, in that order', async () => {
    const { run, commands } = recorder();

    await configureClaudeCode(run);

    expect(commands).toHaveLength(3);
    expect(commands[0]).toBe('mkdir -p ~/.claude');
    expect(commands[1]).toMatch(/^echo '[^']+' \| base64 -d \| python3$/);
    expect(commands[2]).toBe(
      `echo '${b64('{"theme":"dark","permissions":{"defaultMode":"default"}}')}' | base64 -d > ~/.claude/settings.json`,
    );

    const script = decodeEcho(commands[1]);
    expect(script).toContain('data["hasCompletedOnboarding"] = True');
    expect(script).toContain('data["hasSeenAutoDefaultNudge"] = True');
    expect(script).toContain(`data["${BYPASS_PERMISSION_MODE}ModeAccepted"] = True`);
    expect(script).toContain('ws = projects.setdefault("/workspace", {})');
    expect(script).toContain('ws["hasTrustDialogAccepted"] = True');
    expect(script.indexOf('json.load(f)')).toBeLessThan(script.indexOf('data["hasCompletedOnboarding"] = True'));
  });

  it('mirrors an isolated Playwright MCP config when the host has one', async () => {
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    writeFileSync(
      join(h.home, '.claude', 'mcp.json'),
      JSON.stringify({ mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } } }),
    );
    const { run, commands } = recorder();

    await configureClaudeCode(run);

    expect(commands).toHaveLength(4);
    expect(commands[3]).toMatch(/^echo '[^']+' \| base64 -d > ~\/\.claude\/mcp\.json$/);
    expect(JSON.parse(decodeEcho(commands[3])).mcpServers.playwright).toBeDefined();
  });
});

describe('copySkillsToVm', () => {
  it('copies each top-level .md skill file and skips everything else', async () => {
    const skills = join(h.home, '.overdeck', 'skills');
    mkdirSync(join(skills, 'nested'), { recursive: true });
    writeFileSync(join(skills, 'alpha.md'), '# alpha\n');
    writeFileSync(join(skills, 'notes.txt'), 'skip');
    const { run, commands } = recorder();

    await copySkillsToVm(run);

    expect(commands).toEqual([
      'mkdir -p ~/.claude/skills',
      `echo '${b64('# alpha\n')}' | base64 -d > ~/.claude/skills/alpha.md`,
    ]);
  });

  it('runs nothing without a skills directory', async () => {
    const { run, commands } = recorder();
    await copySkillsToVm(run);
    expect(commands).toEqual([]);
  });
});
