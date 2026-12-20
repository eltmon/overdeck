import { feedFamilyOf } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '../../../../src/lib/config-yaml/defaults.js';
import type { NormalizedConfig } from '../../../../src/lib/config-yaml/schema.js';
import {
  _resetLaunchUpdateStateForTests,
  isHarnessAutoUpdateEnabled,
  LAUNCH_UPDATE_TIMEOUT_MS,
  launchUpdateNote,
  type LaunchUpdateSubject,
  runLaunchUpdate,
} from '../../../../src/lib/fleet/harness-auto-update.js';
import { _resetUpdateQueueForTests, runExclusiveUpdate } from '../../../../src/lib/fleet/harness-update-runner.js';

const ARGV = ['/p/bin/npm', 'install', '-g', '--prefix', '/p', '@anthropic-ai/claude-code@latest'];
const MINUTE = 60_000;

// The real shape captured during planning (PAN-6906 "Problem, with evidence").
const OPENCODE_403_OUTPUT = [
  '\u250c  Upgrade',
  '\x1b[91m\x1b[1mError: \x1b[0mUnexpected error',
  '',
  'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
].join('\n');

function globalConfig(harnesses?: NormalizedConfig['harnesses']) {
  return async () => ({ config: { ...DEFAULT_CONFIG, ...(harnesses ? { harnesses } : {}) } as NormalizedConfig });
}

describe('isHarnessAutoUpdateEnabled (PAN-5108 D13, D14)', () => {
  beforeEach(() => {
    _resetLaunchUpdateStateForTests();
  });

  it('is true for a global config with the default harnesses block outside Vitest', async () => {
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal: globalConfig(), env: {} })).toBe(true);
  });

  it('is true when the loaded config has no harnesses block', async () => {
    const loadGlobal = async () => ({ config: { ...DEFAULT_CONFIG, harnesses: undefined } as unknown as NormalizedConfig });
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal, env: {} })).toBe(true);
  });

  it('is false for auto_update: false', async () => {
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal: globalConfig({ autoUpdate: false }), env: {} })).toBe(false);
  });

  it('is false under Vitest without reading the config', async () => {
    const loadGlobal = vi.fn(globalConfig());
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal, env: { VITEST: 'true' } })).toBe(false);
    expect(loadGlobal).not.toHaveBeenCalled();
  });

  it('is false, with one warning, when the config cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const loadGlobal = async () => {
      throw new Error('EACCES');
    };
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal, env: {} })).toBe(false);
    expect(await isHarnessAutoUpdateEnabled({ loadGlobal, env: {} })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('runLaunchUpdate (PAN-5108 D3, D9, D11)', () => {
  beforeEach(() => {
    _resetLaunchUpdateStateForTests();
    _resetUpdateQueueForTests();
  });

  it('returns already-current and never runs the command when the re-check passes', async () => {
    const run = vi.fn(async () => ({ code: 0, output: '' }));

    const outcome = await runLaunchUpdate(ARGV, '/p/bin', async () => true, { run, now: () => 0 });

    expect(outcome).toEqual({ kind: 'already-current' });
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the command with the launch timeout and the PATH directory', async () => {
    const run = vi.fn(async () => ({ code: 0, output: 'ok' }));

    const outcome = await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => 0 });

    expect(outcome).toEqual({ kind: 'ran', code: 0, output: 'ok' });
    expect(run).toHaveBeenCalledWith(ARGV, { timeoutMs: LAUNCH_UPDATE_TIMEOUT_MS, pathDir: '/p/bin' });
  });

  it('does not rerun a failed command inside the 15-minute cooldown', async () => {
    let now = 0;
    const run = vi.fn(async () => ({ code: 1, output: 'npm ERR! EACCES' }));

    const first = await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });
    now = MINUTE;
    const second = await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });

    expect(first).toEqual({ kind: 'ran', code: 1, output: 'npm ERR! EACCES' });
    expect(second).toEqual({ kind: 'cooldown', error: 'npm ERR! EACCES', failedAt: 0 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reruns the command after the cooldown', async () => {
    let now = 0;
    const run = vi.fn(async () => ({ code: 1, output: 'E404' }));

    await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });
    now = 16 * MINUTE;
    await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });

    expect(run).toHaveBeenCalledTimes(2);
  });

  it('builds its own outcome when it joins a run another path started (review: cross-path join)', async () => {
    let finish!: (r: { code: number; output: string }) => void;
    const gate = new Promise<{ code: number; output: string }>((res) => { finish = res; });
    const background = runExclusiveUpdate(ARGV.join(' '), () => gate);
    const run = vi.fn(async () => ({ code: 0, output: '' }));

    const launch = runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => 0 });
    finish({ code: 0, output: 'added 1 package' });

    await background;
    expect(await launch).toEqual({ kind: 'ran', code: 0, output: 'added 1 package' });
    expect(run).not.toHaveBeenCalled();
  });

  it('remembers a failure from a joined run for the cooldown', async () => {
    let finish!: (r: { code: number; output: string }) => void;
    const gate = new Promise<{ code: number; output: string }>((res) => { finish = res; });
    void runExclusiveUpdate(ARGV.join(' '), () => gate);
    const run = vi.fn(async () => ({ code: 0, output: '' }));

    const joined = runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => 0 });
    finish({ code: 1, output: 'E404' });
    await joined;

    expect(await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => MINUTE })).toMatchObject({ kind: 'cooldown', error: 'E404' });
    expect(run).not.toHaveBeenCalled();
  });

  it('runs its own command when the joined run ran none and this launch is still not satisfied', async () => {
    let finish!: (r: null) => void;
    const gate = new Promise<null>((res) => { finish = res; });
    // Another launch with a lower minimum: its pre-check passed, so its job ran no command.
    void runExclusiveUpdate(ARGV.join(' '), () => gate);
    const run = vi.fn(async () => ({ code: 0, output: 'changed 1 package' }));

    const launch = runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => 0 });
    finish(null);

    expect(await launch).toEqual({ kind: 'ran', code: 0, output: 'changed 1 package' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('clears the remembered failure after a success', async () => {
    let now = 0;
    const run = vi.fn()
      .mockResolvedValueOnce({ code: 1, output: 'E404' })
      .mockResolvedValueOnce({ code: 0, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '' });

    await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });
    now = 16 * MINUTE;
    await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });
    now = 17 * MINUTE;
    const third = await runLaunchUpdate(ARGV, '/p/bin', async () => false, { run, now: () => now });

    expect(third.kind).toBe('ran');
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('runLaunchUpdate feed row (PAN-6891 D8)', () => {
  const CODEX = ['/home/u/.local/bin/codex', 'update'];
  const START = Date.UTC(2026, 11, 19, 12, 0, 0);
  let version: string;
  let emit: ReturnType<typeof vi.fn<(entry: { id?: string; level: string; audience: string; message: string }) => Promise<unknown>>>;

  const subject = (): LaunchUpdateSubject => ({
    binary: 'codex',
    label: 'Codex CLI',
    binaryPath: CODEX[0]!,
    model: 'gpt-6.3-astra',
    minimum: '0.177.1',
    installed: '0.157.1',
    current: () => version,
  });
  const satisfied = async (): Promise<boolean> => version === '0.179.0';
  const launch = (run: () => Promise<{ code: number; output: string }>, extra: { subject?: LaunchUpdateSubject } = { subject: subject() }) =>
    runLaunchUpdate(CODEX, '/home/u/.local/bin', satisfied, { run, now: () => START, emit, ...extra });

  beforeEach(() => {
    _resetLaunchUpdateStateForTests();
    _resetUpdateQueueForTests();
    version = '0.157.1';
    emit = vi.fn(async () => true);
  });

  it('writes a start row and replaces it with the result under the same id', async () => {
    const outcome = await launch(async () => {
      expect(emit).toHaveBeenCalledTimes(1);
      version = '0.179.0';
      return { code: 0, output: 'ok' };
    });

    expect(outcome).toEqual({ kind: 'ran', code: 0, output: 'ok' });
    const [start, result] = emit.mock.calls.map(([entry]) => entry);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(start).toEqual({
      id: 'harness-update:launch:codex:2026-12-19T12:00:00.000Z',
      source: 'dashboard',
      level: 'info',
      audience: 'feed',
      message: '[harness-auto-update] Codex CLI: updating 0.157.1 at /home/u/.local/bin/codex. A launch of gpt-6.3-astra needs 0.177.1 and waits for this update.',
    });
    expect(result).toEqual({
      ...start,
      message: '[harness-auto-update] Codex CLI: updated 0.157.1 -> 0.179.0. The launch continues; running sessions keep 0.157.1 until they restart.',
    });
    expect(feedFamilyOf(start!.id!)).toBe('harness-update');
  });

  it('does not wait for the start row before the command, but does before the result row', async () => {
    let landStart!: () => void;
    emit.mockImplementationOnce(() => new Promise<void>((resolve) => { landStart = resolve; }));
    let commandStarted!: () => void;
    const started = new Promise<void>((resolve) => { commandStarted = resolve; });

    const launched = launch(async () => {
      version = '0.179.0';
      commandStarted();
      return { code: 0, output: '' };
    });
    await started;
    await new Promise((resolve) => setImmediate(resolve));
    expect(emit).toHaveBeenCalledTimes(1);

    landStart();
    await launched;
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the output of a failed command', { code: 1, output: '  curl: (6) Could not resolve host.\n' }, 'curl: (6) Could not resolve host'],
    ['the exit code of a silent failure', { code: 7, output: ' ' }, 'exited with code 7'],
    ['the version left by a command that exited 0', { code: 0, output: 'ok' }, 'the update finished, but /home/u/.local/bin/codex still reports 0.157.1'],
  ])('warns with %s', async (_label, commandResult, reason) => {
    await launch(async () => commandResult);

    const result = emit.mock.calls[1]![0];
    expect(result.level).toBe('warn');
    expect(result.id).toBe(emit.mock.calls[0]![0].id);
    expect(result.message).toBe(`[harness-auto-update] Codex CLI: update failed: ${reason}. The launch was refused.`);
  });

  it('names the real OpenCode 403 output with the StatusCode line and no escape character in the feed row (PAN-6906)', async () => {
    await launch(async () => ({ code: 1, output: OPENCODE_403_OUTPUT }));

    const result = emit.mock.calls[1]![0];
    expect(result.message).toContain('StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)');
    expect(result.message).not.toMatch(/\x1b/);
  });

  it('keeps the launch going when a row cannot be written', async () => {
    emit.mockRejectedValue(new Error('dashboard down'));
    await expect(launch(async () => {
      version = '0.179.0';
      return { code: 0, output: '' };
    })).resolves.toMatchObject({ kind: 'ran', code: 0 });
  });

  it('writes nothing for an already-current binary, a joined run or a launch with no subject', async () => {
    const run = vi.fn(async () => ({ code: 0, output: '' }));
    version = '0.179.0';
    expect(await launch(run)).toEqual({ kind: 'already-current' });

    version = '0.157.1';
    let finish!: (r: { code: number; output: string }) => void;
    const gate = new Promise<{ code: number; output: string }>((resolve) => { finish = resolve; });
    void runExclusiveUpdate(CODEX.join(' '), () => gate);
    const joined = launch(run);
    finish({ code: 0, output: 'joined' });
    expect(await joined).toEqual({ kind: 'ran', code: 0, output: 'joined' });
    expect(run).not.toHaveBeenCalled();

    await launch(run, {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('launchUpdateNote (PAN-5108 WI-7)', () => {
  it('names the given CLI in each outcome sentence (PAN-6891)', () => {
    const note = (outcome: Parameters<typeof launchUpdateNote>[0]) => launchUpdateNote(outcome, undefined, 'Codex CLI');
    expect(note({ kind: 'already-current' })).toContain('no Codex CLI update to run');
    expect(note({ kind: 'ran', code: 0, output: '' })).toContain('Overdeck updated Codex CLI automatically');
    expect(note({ kind: 'ran', code: 1, output: 'E404' })).toBe('Overdeck tried to update Codex CLI automatically and it failed: E404.');
  });

  it('names a check that found no update to run', () => {
    expect(launchUpdateNote({ kind: 'already-current' })).toBe(
      'Overdeck found no Claude Code update to run, but the launch binary still reports an older version.',
    );
  });

  it('names a successful update that still left an old version', () => {
    expect(launchUpdateNote({ kind: 'ran', code: 0, output: '' })).toBe(
      'Overdeck updated Claude Code automatically, but the launch binary still reports an older version.',
    );
  });

  it('names a failed update with the first 299 characters of the error line, ending with an ellipsis', () => {
    const output = `npm ERR! EACCES ${'x'.repeat(500)}`;
    const note = launchUpdateNote({ kind: 'ran', code: 1, output });
    expect(note.startsWith('Overdeck tried to update Claude Code automatically and it failed: npm ERR! EACCES')).toBe(true);
    expect(note.endsWith('\u2026.')).toBe(true);
    expect(note.length).toBe('Overdeck tried to update Claude Code automatically and it failed: '.length + 301);
  });

  it('names a failed OpenCode update with the StatusCode line and no terminal codes', () => {
    const note = launchUpdateNote({ kind: 'ran', code: 1, output: OPENCODE_403_OUTPUT }, undefined, 'OpenCode');
    expect(note).toContain('StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)');
    expect(note).not.toMatch(/\x1b/);
  });

  it('falls back to the exit code when the failed update printed nothing', () => {
    expect(launchUpdateNote({ kind: 'ran', code: 7, output: '  ' })).toBe(
      'Overdeck tried to update Claude Code automatically and it failed: exited with code 7.',
    );
  });

  it('names a cooldown with the minutes since the failure', () => {
    expect(launchUpdateNote({ kind: 'cooldown', error: 'E404', failedAt: 0 }, 5 * MINUTE)).toBe(
      "Overdeck's automatic update failed 5 minutes ago and retries after 15 minutes: E404.",
    );
    expect(launchUpdateNote({ kind: 'cooldown', error: 'E404', failedAt: 0 }, 1_000)).toContain('less than a minute ago');
  });
});
