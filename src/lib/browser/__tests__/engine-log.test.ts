import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Cause } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { browserErrorText, browserWarn, createEngineLog, ENGINE_LOG_LINE_LIMIT } from '../engine-log.js';

// PAN-8201 D-5, D-6: Chromium's lines go to their own file and stay out of the dashboard log.

/** A launch error of playwright-core 1.66.1, shortened. */
const PLAYWRIGHT_ERROR = [
  'browserType.launch: Target page, context or browser has been closed',
  'Browser logs:',
  '',
  '<launching> /bin/false --no-sandbox --remote-debugging-pipe',
  '<launched> pid=467351',
  'Call log:',
  '\u001b[2m  - <launching> /bin/false --no-sandbox --remote-debugging-pipe\u001b[22m',
  '\u001b[2m  - [pid=467351] <process did exit: exitCode=1, signal=null>\u001b[22m',
  '',
].join('\n');

/** A context whose in-process implementation holds `collector`, as playwright-core shapes it. */
const clientWith = (impl: unknown) => ({ _connection: { toImpl: () => impl } }) as unknown as BrowserContext;

/** Playwright's RecentLogsCollector: a listener first receives what was logged before it. */
const logsCollector = (logged: string[] = []) => {
  const listeners: Array<(line: string) => void> = [];
  return {
    log: (line: string) => {
      logged.push(line);
      for (const listener of listeners) listener(line);
    },
    onMessage: (listener: (line: string) => void) => {
      for (const line of logged) listener(line);
      listeners.push(listener);
    },
  };
};

let home: string;
let file: string;
const lines = () => readFileSync(file, 'utf8').trimEnd().split('\n');
const engineLog = () => createEngineLog({ file: () => file, warn: () => undefined });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8201-engine-log-'));
  file = join(home, 'logs', 'browser-engine.log');
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('browserErrorText', () => {
  it('drops the engine output that Playwright appends to an error', () => {
    expect(browserErrorText(new Error(PLAYWRIGHT_ERROR))).toBe('browserType.launch: Target page, context or browser has been closed');
    expect(browserErrorText(new Error('page.goto: Timeout\nCall log:\n  - navigating'))).toBe('page.goto: Timeout');
  });

  it('gives a Cause in its pretty form, an empty text for nothing, and any other value as text', () => {
    expect(browserErrorText(Cause.fail(new Error('restore failed')))).toContain('restore failed');
    expect(browserErrorText(undefined)).toBe('');
    expect(browserErrorText(null)).toBe('');
    expect(browserErrorText('EACCES')).toBe('EACCES');
    expect(browserErrorText(5)).toBe('5');
  });
});

describe('browserWarn', () => {
  it('prints the warning and the message before the engine output, and no Chromium line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      browserWarn('[browser] could not save session cookies:', new Error(PLAYWRIGHT_ERROR));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[browser] could not save session cookies:',
        'browserType.launch: Target page, context or browser has been closed',
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('createEngineLog', () => {
  it('writes the lines since the launch and the later ones, in order, cut and owner-only', async () => {
    const collector = logsCollector(['<launching> chrome --proxy-pac-url=data:' + 'A'.repeat(5_000), '<launched> pid=1']);
    expect(engineLog().attach(clientWith({ _browser: { options: { browserLogsCollector: collector } } }), 'default')).toBe(true);
    collector.log('[pid=1][err] ERROR: something');
    await eventually(() => expect(lines()).toHaveLength(3));
    const [launching, launched, error] = lines();
    expect(launching).toHaveLength(ENGINE_LOG_LINE_LIMIT);
    expect(launched).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[default\] <launched> pid=1$/);
    expect(error).toMatch(/ \[default\] \[pid=1\]\[err\] ERROR: something$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reads the collector of a browser, which has no _browser', async () => {
    const collector = logsCollector(['<launched> pid=2']);
    expect(engineLog().attach(clientWith({ options: { browserLogsCollector: collector } }), 'shared')).toBe(true);
    await eventually(() => expect(lines()).toEqual([expect.stringMatching(/ \[shared\] <launched> pid=2$/)]));
  });

  it('writes nothing when playwright-core has another shape', () => {
    const log = engineLog();
    for (const client of [{} as BrowserContext, clientWith(undefined), clientWith({ options: {} })]) {
      expect(log.attach(client, 'default')).toBe(false);
    }
  });

  it('writes the output that a failed launch carries in its error', async () => {
    engineLog().launchFailed(new Error(PLAYWRIGHT_ERROR), 'default');
    await eventually(() => expect(lines()).toHaveLength(7));
    expect(lines()[3]).toMatch(/ \[default\] <launched> pid=467351$/);
  });

  // D-7: one line for the dashboard log when a process ends and nobody asked it to.
  it.each([
    ['a signal', 'exitCode=null, signal=SIGSEGV', 'signal SIGSEGV'],
    ['an exit code', 'exitCode=5, signal=null', 'exit code 5'],
  ])('warns once when a process ends by %s', (_name, exit, how) => {
    const warn = vi.fn();
    const collector = logsCollector(['<launched> pid=7', '[pid=7][err] [1:2:ERROR] <kill> in Chromium output']);
    createEngineLog({ file: () => file, warn }).attach(clientWith({ options: { browserLogsCollector: collector } }), 'default');
    collector.log(`[pid=7] <process did exit: ${exit}>`);
    collector.log('[pid=7] starting temporary directories cleanup');
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `[browser] The browser engine (default) stopped unexpectedly: ${how}. Its own messages are in ${file}.`,
    );
  });

  it.each([
    ['with exit code 0', [], 'exitCode=0, signal=null'],
    ['after a graceful close', ['[pid=7] <gracefully close start>'], 'exitCode=null, signal=SIGTERM'],
    ['after a forced close', ['[pid=7] <forcefully close>'], 'exitCode=1, signal=null'],
    ['after a kill', ['[pid=7] <kill>'], 'exitCode=null, signal=SIGKILL'],
  ])('prints no crash line when a process ends %s', (_name, before, exit) => {
    const warn = vi.fn();
    const collector = logsCollector();
    createEngineLog({ file: () => file, warn }).attach(clientWith({ options: { browserLogsCollector: collector } }), 'shared');
    for (const line of [...before, `[pid=7] <process did exit: ${exit}>`]) collector.log(line);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ignores a write error and writes the next line', async () => {
    const good = file;
    mkdirSync(file, { recursive: true });
    const collector = logsCollector();
    engineLog().attach(clientWith({ options: { browserLogsCollector: collector } }), 'default');
    // The append of this line fails: the file is a folder.
    collector.log('lost');
    file = join(home, 'other', 'browser-engine.log');
    collector.log('kept');
    await eventually(() => expect(lines()).toEqual([expect.stringMatching(/ \[default\] kept$/)]));
    expect(statSync(good).isDirectory()).toBe(true);
  });
});
