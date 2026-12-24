import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dashboardLaunchVerb,
  maybeForwardIsolatedVerbEarly,
  maybePrintVersionAndExit,
  preparseYoloFlag,
} from '../../../src/cli/cli-preflight.js';

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function exitSpy() {
  return vi.fn((code: number): never => {
    throw new ExitCalled(code);
  });
}

describe('maybePrintVersionAndExit (PAN-6443)', () => {
  let dir: string;
  let packageJson: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pan-6443-preflight-'));
    packageJson = join(dir, 'package.json');
    writeFileSync(packageJson, JSON.stringify({ name: 'fixture', version: '1.2.3' }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['--version', '-V'])('prints the version and exits 0 for exactly `pan %s`', (flag) => {
    const write = vi.fn();
    const exit = exitSpy();

    expect(() => maybePrintVersionAndExit(packageJson, ['node', 'pan', flag], write, exit)).toThrow(ExitCalled);

    expect(write).toHaveBeenCalledWith('1.2.3\n');
    expect(exit).toHaveBeenCalledWith(0);
  });

  it.each([
    [['node', 'pan', 'doctor', '--version']],
    [['node', 'pan', '--version', 'x']],
  ])('leaves %j to Commander', (argv) => {
    const write = vi.fn();
    const exit = exitSpy();

    maybePrintVersionAndExit(packageJson, argv, write, exit);

    expect(write).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('preparseYoloFlag', () => {
  it('strips a bare --yolo before the subcommand and sets PAN_YOLO=true', () => {
    const argv = ['node', 'pan', '--yolo', 'up'];
    const env: NodeJS.ProcessEnv = {};

    preparseYoloFlag(argv, env);

    expect(argv).toEqual(['node', 'pan', 'up']);
    expect(env.PAN_YOLO).toBe('true');
  });

  it('reads --yolo=false after the subcommand', () => {
    const argv = ['node', 'pan', 'up', '--yolo=false'];
    const env: NodeJS.ProcessEnv = {};

    preparseYoloFlag(argv, env);

    expect(argv).toEqual(['node', 'pan', 'up']);
    expect(env.PAN_YOLO).toBe('false');
  });

  it('reads --no-yolo as false', () => {
    const argv = ['node', 'pan', '--no-yolo'];
    const env: NodeJS.ProcessEnv = {};

    preparseYoloFlag(argv, env);

    expect(argv).toEqual(['node', 'pan']);
    expect(env.PAN_YOLO).toBe('false');
  });

  it('consumes an explicit boolean-ish value after --yolo', () => {
    const argv = ['node', 'pan', '--yolo', 'no', 'up'];
    const env: NodeJS.ProcessEnv = {};

    preparseYoloFlag(argv, env);

    expect(argv).toEqual(['node', 'pan', 'up']);
    expect(env.PAN_YOLO).toBe('no');
  });
});

describe('maybeForwardIsolatedVerbEarly (PAN-6443)', () => {
  it('never loads the forwarder without an agent token file', async () => {
    const load = vi.fn();
    const exit = exitSpy();

    await maybeForwardIsolatedVerbEarly(['node', 'pan', 'done', 'PAN-1'], { OVERDECK_AGENT_TOKEN_FILE: '' }, load, exit);

    expect(load).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('never loads the forwarder when argv[2] is an option', async () => {
    const load = vi.fn();
    const exit = exitSpy();

    await maybeForwardIsolatedVerbEarly(['node', 'pan', '--help'], { OVERDECK_AGENT_TOKEN_FILE: '/token' }, load, exit);

    expect(load).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('forwards the verb and exits with its code', async () => {
    const env: NodeJS.ProcessEnv = { OVERDECK_AGENT_TOKEN_FILE: '/token' };
    const maybeForwardIsolatedVerb = vi.fn(async () => 7);
    const exit = exitSpy();

    await expect(maybeForwardIsolatedVerbEarly(
      ['node', 'pan', 'done', 'PAN-1'],
      env,
      async () => ({ maybeForwardIsolatedVerb }),
      exit,
    )).rejects.toThrow(ExitCalled);

    expect(maybeForwardIsolatedVerb).toHaveBeenCalledWith(['done', 'PAN-1'], { env });
    expect(exit).toHaveBeenCalledWith(7);
  });

  it('continues locally when the forwarder returns null', async () => {
    const maybeForwardIsolatedVerb = vi.fn(async () => null);
    const exit = exitSpy();

    await maybeForwardIsolatedVerbEarly(
      ['node', 'pan', 'status'],
      { OVERDECK_AGENT_TOKEN_FILE: '/token' },
      async () => ({ maybeForwardIsolatedVerb }),
      exit,
    );

    expect(maybeForwardIsolatedVerb).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('PAN-6907: waits for an asynchronous exit', async () => {
    const maybeForwardIsolatedVerb = vi.fn(async () => 7);
    let release: (() => void) | undefined;
    const exit = vi.fn(
      (_code: number) =>
        new Promise<never>((_resolve, reject) => {
          release = () => reject(new ExitCalled(_code));
        }),
    );

    let settled = false;
    const pending = maybeForwardIsolatedVerbEarly(
      ['node', 'pan', 'done', 'PAN-1'],
      { OVERDECK_AGENT_TOKEN_FILE: '/token' },
      async () => ({ maybeForwardIsolatedVerb }),
      exit,
    ).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(exit).toHaveBeenCalledWith(7);

    release?.();
    await pending;
    expect(settled).toBe(true);
  });
});

describe('dashboardLaunchVerb (PAN-7119)', () => {
  it.each([
    [['serve'], 'serve'],
    [['serve', '--port', '4011', '--no-open'], 'serve'],
    [['up'], 'up'],
    [['restart'], 'restart'],
    [['restart', '--now'], 'restart'],
    [['restart', '--full'], 'restart'],
    [['restart', '--dashboard'], 'restart'],
    [['connect'], 'connect'],
    [['join', 'BCDF-GHJK'], 'join'],
  ])('returns the verb for %j', (args, verb) => {
    expect(dashboardLaunchVerb(['node', 'pan', ...args])).toBe(verb);
  });

  it.each([
    [['restart', '--cliproxy']],
    [['restart', '--traefik']],
    [['restart', 'approve']],
    [['restart', 'hold', '--reason', 'x']],
    [['restart', 'release']],
    [['up', '--help']],
    [['serve', '-h']],
    [['restart', '--help']],
    [['project', 'list']],
    [['--help']],
    [[]],
  ])('returns null for %j', (args) => {
    expect(dashboardLaunchVerb(['node', 'pan', ...args])).toBeNull();
  });
});
