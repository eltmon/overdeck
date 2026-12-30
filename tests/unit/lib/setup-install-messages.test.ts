/** PAN-8103: Home shows the message of a failed install as it is, so the real installs name no command in it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EnsureHerdrDeps, EnsureHerdrOptions } from '../../../src/lib/herdr-setup/ensure.js';
import type { SocatDeps } from '../../../src/lib/isolation-prereqs/socat.js';

/** What the real functions get in place of this computer. */
const host = vi.hoisted(() => ({ herdr: {} as object, socat: {} as object }));

vi.mock('../../../src/lib/herdr-setup/ensure.js', async (original) => {
  const actual = await original<typeof import('../../../src/lib/herdr-setup/ensure.js')>();
  return { ...actual, ensureHerdr: (options: EnsureHerdrOptions) => actual.ensureHerdr({ ...options, deps: { ...options.deps, ...host.herdr } }) };
});
vi.mock('../../../src/lib/isolation-prereqs/socat.js', async (original) => {
  const actual = await original<typeof import('../../../src/lib/isolation-prereqs/socat.js')>();
  return { ...actual, ensureSocatInstalled: () => actual.ensureSocatInstalled(host.socat as SocatDeps) };
});

import { parseHerdrStatus } from '../../../src/lib/herdr-setup/status.js';
import { defaultSetupInstallRunners, type SetupInstallTarget } from '../../../src/lib/setup-installer.js';
import { STATUS_RUNNING_JSON } from './herdr-setup/fixtures.js';

const COMMAND = /\b(pan|brew|sudo)\b/;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'setup-messages-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function failure(target: SetupInstallTarget, managed = {}): Promise<string> {
  const error = await defaultSetupInstallRunners(managed)[target](() => undefined).then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

const answer = (status: number, body = 'wrong'): typeof fetch => async () => new Response(body, { status });

describe('the message of a failed Herdr install', () => {
  const running = parseHerdrStatus(STATUS_RUNNING_JSON)!;
  function useHerdr(config: string, over: EnsureHerdrDeps = {}): string {
    const path = join(home, '.config', 'herdr', 'config.toml');
    mkdirSync(join(home, '.config', 'herdr'), { recursive: true });
    writeFileSync(path, config);
    host.herdr = {
      env: {},
      home,
      exec: async () => ({ stdout: '', stderr: 'expected `]`', exitCode: 1 }),
      selection: async () => ({ backend: 'herdr', source: 'default', diagnostic: '' }),
      probe: async () => ({ binary: '/b/herdr', session: 'overdeck', socket: '/s', socketExists: false, available: false }),
      fetchLatest: async () => null,
      readVersion: async () => '0.9.1',
      readStatus: async () => ({ ...running, server: { ...running.server, running: false } }),
      ensureChannel: async () => 'stable',
      ensureServer: async () => ({ running: false, reason: 'session socket did not appear within 10s' }),
      ensureIntegrations: async () => ({ installed: [], already: [], skipped: [] }),
      ...over,
    } satisfies EnsureHerdrDeps;
    return path;
  }

  it.each([
    ['an inline table', 'session = { foo = 1 }\n', '`session` is an inline table'],
    ['a file Herdr cannot read either', '[session\n', 'fix the syntax'],
  ])('names the file and the change for %s', async (_case, config, detail) => {
    const path = useHerdr(config);
    const message = await failure('herdr');
    expect(message).toMatch(/^Overdeck did not start Herdr, because /);
    expect(message).toContain(path);
    expect(message).toContain(detail);
    expect(message).toMatch(/Then press Try again\.$/);
    expect(message).not.toMatch(COMMAND);
  });

  it('says so when Herdr does not answer', async () => {
    useHerdr('session = { foo = 1 }\n', { readStatus: async () => null });
    const message = await failure('herdr');
    expect(message).toMatch(/^Herdr did not answer/);
    expect(message).not.toMatch(COMMAND);
  });

  it('names a failed download and a server that does not start', async () => {
    useHerdr('');
    expect(await failure('herdr')).not.toMatch(COMMAND);
    useHerdr('', {
      probe: async () => ({ binary: null, session: 'overdeck', socket: '/s', socketExists: false, available: false }),
      installBinary: async () => { throw new Error('HTTP 503'); },
    });
    expect(await failure('herdr')).toBe('Herdr install failed: HTTP 503');
  });
});

describe('the message of a failed socat install', () => {
  it.each<[string, SocatDeps, string]>([
    ['an HTTP error', { fetchImpl: answer(503) }, 'HTTP 503'],
    ['bytes that do not match the pin', { fetchImpl: answer(200) }, 'nothing was installed'],
    ['a processor without a build', { arch: 'riscv64' }, 'No Overdeck socat build for riscv64'],
  ])('names no command after %s', async (_case, deps, detail) => {
    host.socat = { home, platform: 'linux', arch: 'x64', ...deps } satisfies SocatDeps;
    const message = await failure('socat');
    expect(message).toContain(detail);
    expect(message).not.toMatch(COMMAND);
  });
});

describe('the message of a failed managed tool', () => {
  it.each([
    ['an HTTP error', { platform: 'linux', arch: 'x64', fetchImpl: answer(503) }, 'HTTP 503'],
    ['a system without a build', { platform: 'freebsd', arch: 'x64' }, 'Overdeck has no'],
  ])('names no command after %s', async (_case, deps, detail) => {
    const message = await failure('tools', { home, userHome: home, pathEnv: join(home, 'none'), shell: '/bin/false', ...deps });
    expect(message).toContain(detail);
    expect(message).not.toMatch(COMMAND);
  });
});
