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

// The real write, which one test makes fail.
vi.mock('../../claude-settings-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../claude-settings-file.js')>();
  return { ...actual, atomicWriteJson: vi.fn(actual.atomicWriteJson) };
});

import { atomicWriteJson } from '../../claude-settings-file.js';
import { getCavemanHooksDir } from '../setup.js';
import {
  determineCavemanVariant,
  injectCavemanSettings,
  injectMemoryHookSettings,
  isDuplicateMemoryHook,
  overdeckWorkspaceHooks,
  readCavemanVariant,
  repairWorkspaceMemoryHooks,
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
    expect(commands(hooks).SessionStart).toEqual([expect.stringContaining('overdeck-caveman-activate.js')]);
    expect(commands(hooks).Stop).toEqual([expect.stringMatching(/overdeck-memory-hook\.js" turn$/)]);
    expect(JSON.stringify(hooks)).not.toContain('planted');
  });

  it('adds nothing in a directory Overdeck did not set up, such as an item worktree', async () => {
    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(join(workspaceDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
    expect(await overdeckWorkspaceHooks(workspaceDir)).toEqual({});
  });
});

describe('injectMemoryHookSettings', () => {
  it('installs only the turn memory hook into fresh settings (PAN-7461)', async () => {
    await injectMemoryHookSettings(workspaceDir);

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'command', timeout: 1 });
    expect(settings.hooks.Stop[0].hooks[0].command).toContain('overdeck-memory-hook.js" turn');
    expect(Object.keys(settings.hooks)).toEqual(['Stop']);

    const scriptPath = settings.hooks.Stop[0].hooks[0].command.match(/node "([^"]+)" turn/)?.[1];
    expect(scriptPath).toContain(join(process.env.OVERDECK_HOME!, 'hooks', 'memory', 'overdeck-memory-hook.js'));
    expect(scriptPath).not.toContain(workspaceDir);
    const script = readFileSync(scriptPath, 'utf-8');
    expect(script).toContain('/api/memory/turn');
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
    expect(settings.hooks.SessionStart).toBeUndefined();
    expect(settings.hooks.UserPromptSubmit).toBeUndefined();
  });

  it('reinstalls the memory hook after workspace settings are recreated', async () => {
    await injectMemoryHookSettings(workspaceDir);
    rmSync(join(workspaceDir, '.claude'), { recursive: true, force: true });
    mkdirSync(workspaceDir, { recursive: true });

    await injectMemoryHookSettings(workspaceDir);

    const settings = JSON.parse(readFileSync(join(workspaceDir, '.claude', 'settings.json'), 'utf-8'));
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.SessionStart).toBeUndefined();
    expect(settings.hooks.UserPromptSubmit).toBeUndefined();
    const scriptPath = settings.hooks.Stop[0].hooks[0].command.match(/node "([^"]+)" turn/)?.[1];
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
    const scriptPath = settings.hooks.Stop[0].hooks[0].command.match(/node "([^"]+)" turn/)?.[1] as string;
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
        const child = spawn(process.execPath, [scriptPath, 'turn'], {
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

// ─── the duplicate memory hooks (PAN-7461) ────────────────────────────────────

describe('repairWorkspaceMemoryHooks (PAN-7461)', () => {
  const script = () => join(process.env.OVERDECK_HOME!, 'hooks', 'memory', 'overdeck-memory-hook.js');
  const hook = (command: string) => ({ type: 'command', command, timeout: 1 });
  const settingsPath = (name = 'settings.json') => join(workspaceDir, '.claude', name);
  const writeSettings = (content: string, name?: string) => {
    mkdirSync(join(workspaceDir, '.claude'), { recursive: true });
    writeFileSync(settingsPath(name), content);
  };
  const oldSettings = () => ({
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: {
      PreToolUse: [],
      Stop: [{ matcher: '.*', hooks: [hook(`node "${script()}" turn`)] }],
      SessionStart: [
        { hooks: [hook('node "/x/overdeck-caveman-activate.js"')] },
        { matcher: '.*', hooks: [hook(`node "${script()}" session-start`)] },
      ],
      UserPromptSubmit: [{ matcher: '.*', hooks: [hook(`node "${script()}" prompt-inject`), hook('echo mine')] }],
    },
  });
  const repairedSettings = () => ({
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: {
      PreToolUse: [],
      Stop: [{ matcher: '.*', hooks: [hook(`node "${script()}" turn`)] }],
      SessionStart: [{ hooks: [hook('node "/x/overdeck-caveman-activate.js"')] }],
      UserPromptSubmit: [{ matcher: '.*', hooks: [hook('echo mine')] }],
    },
  });

  it.each([
    ['node "/h/.overdeck/hooks/memory/overdeck-memory-hook.js" prompt-inject', true],
    ['node "/h/.overdeck/hooks/memory/overdeck-memory-hook.js" session-start', true],
    ['node /h/.older-home/hooks/memory/older-memory-hook.js prompt-inject', true],
    ['node "/h/.overdeck/hooks/memory/overdeck-memory-hook.js" turn', false],
    ['node "/h/mine/overdeck-memory-hook.js" prompt-inject', false],
    ['/h/.overdeck/bin/user-prompt-submit-hook', false],
  ])('isDuplicateMemoryHook(%s) is %s', (command, expected) => {
    expect(isDuplicateMemoryHook(command)).toBe(expected);
  });

  it('removes both duplicates from both settings files and keeps everything else', async () => {
    writeSettings(JSON.stringify(oldSettings()));
    writeSettings(JSON.stringify(oldSettings()), 'settings.local.json');

    const updated = await repairWorkspaceMemoryHooks([join(testBase, 'gone'), workspaceDir]);

    expect(updated).toEqual([settingsPath(), settingsPath('settings.local.json')]);
    for (const path of updated) expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(repairedSettings());
  });

  it('goes on with the other files when one cannot be written', async () => {
    writeSettings(JSON.stringify(oldSettings()));
    writeSettings(JSON.stringify(oldSettings()), 'settings.local.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(atomicWriteJson).mockImplementationOnce(() => { throw new Error('EACCES'); });

    expect(await repairWorkspaceMemoryHooks([workspaceDir])).toEqual([settingsPath('settings.local.json')]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(settingsPath()));
  });

  it('drops an event that only held a duplicate', async () => {
    writeSettings(JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [hook(`node "${script()}" prompt-inject`)] }] } }));
    await repairWorkspaceMemoryHooks([workspaceDir]);
    expect(JSON.parse(readFileSync(settingsPath(), 'utf-8'))).toEqual({ hooks: {} });
  });

  it.each([
    ['unparseable', '{ "hooks": { nope'],
    ['oddly shaped', '{"hooks":{"Stop":"x","SessionStart":[null,{"hooks":"y"},{"hooks":[{"type":"prompt"}]}]}}'],
    ['already clean', '{"hooks":{"Stop":[]},   "model":"opus"}'],
  ])('keeps the exact bytes of an %s file', async (_label, content) => {
    writeSettings(content);
    expect(await repairWorkspaceMemoryHooks([workspaceDir])).toEqual([]);
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(content);
  });

  it('writes nothing on the second run', async () => {
    writeSettings(JSON.stringify(oldSettings()));
    await repairWorkspaceMemoryHooks([workspaceDir]);
    const once = readFileSync(settingsPath(), 'utf-8');
    expect(await repairWorkspaceMemoryHooks([workspaceDir])).toEqual([]);
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(once);
  });

  it('rewrites an installed script and never installs a missing one', async () => {
    await repairWorkspaceMemoryHooks([]);
    expect(existsSync(script())).toBe(false);
    mkdirSync(join(script(), '..'), { recursive: true });
    writeFileSync(script(), '// old script');
    expect(await repairWorkspaceMemoryHooks([])).toEqual([]);
    expect(readFileSync(script(), 'utf-8')).toContain('/api/memory/turn');
  });

  it('workspace setup also removes the duplicates it finds', async () => {
    writeSettings(JSON.stringify(oldSettings()));
    await injectMemoryHookSettings(workspaceDir);
    expect(JSON.parse(readFileSync(settingsPath(), 'utf-8'))).toEqual(repairedSettings());
  });

  it('the script sends no request and prints nothing for the arguments of an old registration', async () => {
    const { createServer } = await import('node:http');
    const { spawn } = await import('node:child_process');
    await injectMemoryHookSettings(workspaceDir);
    const urls: string[] = [];
    const server = createServer((req, res) => {
      urls.push(req.url!);
      req.resume();
      req.on('end', () => res.end(JSON.stringify({ ok: true, context: 'memory' })));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      const run = (argument: string) => new Promise<string>((resolve) => {
        const child = spawn(process.execPath, [script(), argument], {
          env: { ...process.env, OVERDECK_DASHBOARD_URL: `http://127.0.0.1:${port}`, OVERDECK_AGENT_TOKEN_FILE: '' },
        });
        let output = '';
        child.stdout.on('data', (chunk) => { output += chunk; });
        child.stderr.on('data', (chunk) => { output += chunk; });
        child.on('close', () => resolve(output));
        child.stdin.end(JSON.stringify({ prompt: 'hi', session_id: 's1' }));
      });
      expect(await run('prompt-inject')).toBe('');
      expect(await run('session-start')).toBe('');
      expect(urls).toEqual([]);
      await run('turn');
      expect(urls).toEqual(['/api/memory/turn']);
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
