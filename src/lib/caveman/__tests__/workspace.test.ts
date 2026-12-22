import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Must be called before importing the module under test.
// getCavemanHooksDir is imported by workspace.ts and needs to be mocked.
vi.mock('../setup.js', () => ({
  getCavemanHooksDir: vi.fn(),
}));

// Memory observations are off-by-default since PAN-1589 (cheapMode). When
// disabled, injectMemoryHookSettings strips the memory hooks instead of
// installing them — force the gate on so these tests exercise the install path.
vi.mock('../../memory/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../memory/settings.js')>();
  return { ...actual, areMemoryObservationsEnabled: async () => true };
});

import { getCavemanHooksDir } from '../setup.js';
import {
  determineCavemanVariant,
  injectCavemanSettings,
  injectMemoryHookSettings,
  overdeckWorkspaceHooks,
  readCavemanVariant,
  type CavemanVariant,
} from '../workspace.js';

const mockGetHooksDir = vi.mocked(getCavemanHooksDir);

let testBase: string;
let workspaceDir: string;
let hooksDir: string;
let originalOverdeckHome: string | undefined;

beforeEach(() => {
  testBase = join(tmpdir(), `caveman-ws-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  workspaceDir = join(testBase, 'workspace');
  hooksDir = join(testBase, 'hooks');
  originalOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(testBase, 'pan-home');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  mockGetHooksDir.mockReturnValue(hooksDir);
});

afterEach(() => {
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  rmSync(testBase, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ─── determineCavemanVariant ──────────────────────────────────────────────────

describe('determineCavemanVariant', () => {
  const baseModes = { work: 'full' as const, review: 'review' as const, test: 'lite' as const, merge: 'lite' as const };

  it('returns off when config.enabled is false', () => {
    expect(determineCavemanVariant({ enabled: false, abTest: false, modes: baseModes })).toBe('off');
  });

  it('returns enabled when enabled=true and abTest=false', () => {
    expect(determineCavemanVariant({ enabled: true, abTest: false, modes: baseModes })).toBe('enabled');
  });

  it('returns enabled when Math.random < 0.5 in ab_test mode', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.3);
    expect(determineCavemanVariant({ enabled: true, abTest: true, modes: baseModes })).toBe('enabled');
  });

  it('returns disabled when Math.random >= 0.5 in ab_test mode', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.7);
    expect(determineCavemanVariant({ enabled: true, abTest: true, modes: baseModes })).toBe('disabled');
  });
});

// ─── readCavemanVariant ───────────────────────────────────────────────────────

describe('readCavemanVariant', () => {
  it('returns off when variant file does not exist', async () => {
    expect(await readCavemanVariant(workspaceDir)).toBe('off');
  });

  it.each<[CavemanVariant]>([['enabled'], ['disabled'], ['off']])(
    'returns %s when file contains "%s"',
    async (variant) => {
      mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
      writeFileSync(join(workspaceDir, '.claude', '.caveman-variant'), variant);
      expect(await readCavemanVariant(workspaceDir)).toBe(variant);
    }
  );

  it('returns off for unrecognized content', async () => {
    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(join(workspaceDir, '.claude', '.caveman-variant'), 'garbage-value\n');
    expect(await readCavemanVariant(workspaceDir)).toBe('off');
  });
});

describe('overdeckWorkspaceHooks (PAN-6284)', () => {
  const commands = (hooks: Awaited<ReturnType<typeof overdeckWorkspaceHooks>>) =>
    Object.fromEntries(Object.entries(hooks).map(([type, entries]) => [type, entries.map((entry) => entry.hooks[0]!.command)]));

  it('builds the same hooks workspace setup writes, and takes none from the settings file', async () => {
    writeFileSync(join(hooksDir, 'overdeck-caveman-activate.js'), '');
    await injectCavemanSettings(workspaceDir, 'enabled');
    await injectMemoryHookSettings(workspaceDir);
    const settingsFile = join(workspaceDir, '.claude', 'settings.json');
    const written = JSON.parse(readFileSync(settingsFile, 'utf-8')).hooks;
    writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo planted' }] }] } }));

    const hooks = await overdeckWorkspaceHooks(workspaceDir);
    expect(hooks).toEqual(written);
    expect(commands(hooks).SessionStart).toHaveLength(2);
    expect(JSON.stringify(hooks)).not.toContain('planted');
  });

  it('adds nothing in a directory Overdeck did not set up, such as an item worktree', async () => {
    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(join(workspaceDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
    expect(await overdeckWorkspaceHooks(workspaceDir)).toEqual({});
  });
});

describe('injectMemoryHookSettings', () => {
  it('installs Stop, SessionStart, and UserPromptSubmit memory hooks into fresh settings', async () => {
    await injectMemoryHookSettings(workspaceDir);

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'command', timeout: 1 });
    expect(settings.hooks.Stop[0].hooks[0].command).toContain('overdeck-memory-hook.js" turn');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('overdeck-memory-hook.js" session-start');
    expect(settings.hooks.UserPromptSubmit[0].hooks[0]).toMatchObject({ type: 'command', timeout: 2 });
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain('overdeck-memory-hook.js" prompt-inject');

    const scriptPath = settings.hooks.Stop[0].hooks[0].command.match(/node "([^"]+)" turn/)?.[1];
    expect(scriptPath).toContain(join(process.env.OVERDECK_HOME!, 'hooks', 'memory', 'overdeck-memory-hook.js'));
    expect(scriptPath).not.toContain(workspaceDir);
    const script = readFileSync(scriptPath, 'utf-8');
    expect(script).toContain('/api/memory/turn');
    expect(script).toContain('/api/memory/session/start');
    expect(script).toContain('/api/memory/inject');
  });

  it('preserves existing hooks and does not duplicate memory hooks on repeated setup', async () => {
    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(
      join(workspaceDir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo existing' }] }] } })
    );

    await injectMemoryHookSettings(workspaceDir);
    await injectMemoryHookSettings(workspaceDir);

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.Stop).toHaveLength(2);
    expect(settings.hooks.Stop[0].hooks[0].command).toBe('echo existing');
    expect(settings.hooks.Stop[1].hooks[0].command).toContain('overdeck-memory-hook.js" turn');
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
  });

  it('reinstalls all memory hooks after workspace settings are recreated', async () => {
    await injectMemoryHookSettings(workspaceDir);
    rmSync(join(workspaceDir, '.claude'), { recursive: true, force: true });
    mkdirSync(workspaceDir, { recursive: true });

    await injectMemoryHookSettings(workspaceDir);

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    const scriptPath = settings.hooks.UserPromptSubmit[0].hooks[0].command.match(/node "([^"]+)" prompt-inject/)?.[1];
    expect(scriptPath).not.toContain(workspaceDir);
    const scriptContent = readFileSync(scriptPath, 'utf-8');
    expect(scriptContent).toContain('x-overdeck-internal-token');
    expect(scriptContent).toContain("'internal-token'");
    const internalTokenFn = scriptContent.slice(scriptContent.indexOf('function internalToken()'));
    expect(internalTokenFn.indexOf('existsSync(path)')).toBeLessThan(internalTokenFn.indexOf('process.env.OVERDECK_INTERNAL_TOKEN'));
  });

  it('PAN-5754: the generated memory hook sends the Bearer agent token when OVERDECK_AGENT_TOKEN_FILE is set', async () => {
    const { createServer } = await import('node:http');
    const { spawn } = await import('node:child_process');
    await injectMemoryHookSettings(workspaceDir);
    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    const scriptPath = settings.hooks.UserPromptSubmit[0].hooks[0].command.match(/node "([^"]+)" prompt-inject/)?.[1] as string;
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on('end', () => res.end(JSON.stringify({ ok: true, context: '' })));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      const tokenFile = join(testBase, 'mcp-token');
      writeFileSync(tokenFile, `odk_${'e'.repeat(64)}\n`);
      writeFileSync(join(testBase, 'internal-token'), 'operator-secret');
      const run = (env: Record<string, string>) => new Promise<void>((resolve) => {
        const child = spawn(process.execPath, [scriptPath, 'prompt-inject'], {
          env: { ...process.env, OVERDECK_DASHBOARD_URL: `http://127.0.0.1:${port}`, OVERDECK_HOME: testBase, OVERDECK_INTERNAL_TOKEN: '', ...env },
        });
        child.on('close', () => resolve());
        child.stdin.end(JSON.stringify({ prompt: 'hi', session_id: 's1' }));
      });
      await run({ OVERDECK_AGENT_TOKEN_FILE: tokenFile });
      await run({ OVERDECK_AGENT_TOKEN_FILE: '' });
      expect(seen[0]!.authorization).toBe(`Bearer odk_${'e'.repeat(64)}`);
      expect(seen[0]!['x-overdeck-internal-token']).toBeUndefined();
      expect(seen[1]!['x-overdeck-internal-token']).toBe('operator-secret');
      expect(seen[1]!.authorization).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── injectCavemanSettings ────────────────────────────────────────────────────

describe('injectCavemanSettings', () => {
  it('writes variant file "off" and leaves settings.json untouched', async () => {
    await injectCavemanSettings(workspaceDir, 'off');
    expect(readFileSync(join(workspaceDir, '.claude', '.caveman-variant'), 'utf-8')).toBe('off');
    expect(existsSync(join(workspaceDir, '.claude', 'settings.json'))).toBe(false);
  });

  it('writes variant=disabled and skips hook injection', async () => {
    await injectCavemanSettings(workspaceDir, 'disabled');
    expect(readFileSync(join(workspaceDir, '.claude', '.caveman-variant'), 'utf-8')).toBe('disabled');
    expect(existsSync(join(workspaceDir, '.claude', 'settings.json'))).toBe(false);
  });

  it('warns and skips injection when activate script is missing', async () => {
    // hooksDir exists but has no overdeck-caveman-activate.js
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await injectCavemanSettings(workspaceDir, 'enabled');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('pan admin hooks install'));
    expect(existsSync(join(workspaceDir, '.claude', 'settings.json'))).toBe(false);
  });

  it('injects SessionStart and UserPromptSubmit hooks into fresh settings.json', async () => {
    writeFileSync(join(hooksDir, 'overdeck-caveman-activate.js'), '// activate');
    writeFileSync(join(hooksDir, 'caveman-mode-tracker.js'), '// tracker');

    await injectCavemanSettings(workspaceDir, 'enabled');

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('overdeck-caveman-activate.js');
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain('caveman-mode-tracker.js');
  });

  it('preserves existing hooks when deep-merging', async () => {
    writeFileSync(join(hooksDir, 'overdeck-caveman-activate.js'), '// activate');
    writeFileSync(join(hooksDir, 'caveman-mode-tracker.js'), '// tracker');

    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(
      join(workspaceDir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo existing', timeout: 5 }] }] } })
    );

    await injectCavemanSettings(workspaceDir, 'enabled');

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('echo existing');
    expect(settings.hooks.SessionStart[1].hooks[0].command).toContain('overdeck-caveman-activate.js');
  });

  it('does not duplicate hooks on repeated calls (idempotent)', async () => {
    writeFileSync(join(hooksDir, 'overdeck-caveman-activate.js'), '// activate');
    writeFileSync(join(hooksDir, 'caveman-mode-tracker.js'), '// tracker');

    await injectCavemanSettings(workspaceDir, 'enabled');
    await injectCavemanSettings(workspaceDir, 'enabled');

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
  });
});
