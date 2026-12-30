/** PAN-8131: on Windows CLIProxy arrives with the first model that needs it, and not before. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../helpers/eventually.js';

let home: string;
let cliproxy: typeof import('../../src/lib/cliproxy.js');
const on = (platform: NodeJS.Platform) => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);

beforeEach(async () => {
  home = join(mkdtempSync(join(tmpdir(), 'pan-8131-cliproxy-')), 'home');
  vi.stubEnv('OVERDECK_HOME', home);
  vi.resetModules();
  cliproxy = await import('../../src/lib/cliproxy.js');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(join(home, '..'), { recursive: true, force: true });
});

function machine({ start = async () => undefined, answers = true }: { start?: () => Promise<void>; answers?: boolean } = {}) {
  let started = false;
  return {
    running: vi.fn(async () => started),
    start: vi.fn(async () => { await start(); started = true; }),
    answers: vi.fn(async () => answers),
  };
}

describe('a start without a model', () => {
  it('downloads and writes nothing on Windows', async () => {
    on('win32');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(cliproxy.cliproxyWaitsForModel()).toBe(true);
    await cliproxy.startCliproxy();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(false);
  });

  it('is not held back on Linux and macOS', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      on(platform);
      expect(cliproxy.cliproxyWaitsForModel()).toBe(false);
    }
  });
});

describe('ensureCliproxyForModel', () => {
  it('starts it once for two launches at the same time, and not again while it runs', async () => {
    on('win32');
    let downloaded!: () => void;
    const deps = machine({ start: () => new Promise((resolve) => { downloaded = resolve; }) });
    const ready = vi.fn();
    const launches = [cliproxy.ensureCliproxyForModel(deps), cliproxy.ensureCliproxyForModel(deps)].map((launch) => launch.then(ready));
    await eventually(() => expect(deps.start).toHaveBeenCalled());
    expect(ready).not.toHaveBeenCalled();
    downloaded();
    await Promise.all(launches);
    await cliproxy.ensureCliproxyForModel(deps);
    expect(deps.start).toHaveBeenCalledTimes(1);
  });

  it('says why it could not be loaded, names no command, and tries again at the next launch', async () => {
    on('win32');
    const deps = machine({ start: async () => { throw new Error('HTTP 503 from https://github.com/x'); } });
    const launch = () => cliproxy.ensureCliproxyForModel(deps);
    await expect(launch()).rejects.toThrow(
      /^CLIProxy, which connects this model to your ChatGPT sign-in, could not be loaded: HTTP 503 from https:\/\/github\.com\/x$/);
    await expect(launch()).rejects.toThrow(/^(?!.*\bpan\b)/);
    expect(deps.start).toHaveBeenCalledTimes(2);
  });

  it('gives up when it does not answer within 15 seconds', async () => {
    on('win32');
    vi.useFakeTimers();
    const failure = cliproxy.ensureCliproxyForModel(machine({ answers: false })).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(15_250);
    expect(await failure).toContain('could not be loaded: it did not answer within 15 seconds');
  });

  it('does nothing on Linux and macOS', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      on(platform);
      const deps = machine();
      await cliproxy.ensureCliproxyForModel(deps);
      expect(deps.running).not.toHaveBeenCalled();
      expect(deps.start).not.toHaveBeenCalled();
    }
  });
});
