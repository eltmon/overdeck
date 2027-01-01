/**
 * PAN-6434 NFR-1 (rule R1): Overdeck never reads, copies or forwards agy's sign-in.
 *
 * Behavioral check: every file path the Antigravity auth and usage modules open is recorded
 * through pass-through spies on the fs modules, and every agy command through a fake
 * execFile. No path may be under a `.gemini` directory; under the isolated gemini dir only
 * `antigravity-cli/settings.json` may be read; the only agy commands are
 * `login --status` and `usage --json`. Two paths may be looked at, but never opened: agy's
 * keyring marker, and on Linux the `.gemini` link in the home of agy's commands (PAN-8321).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { recorded, spyFs } = await vi.hoisted(async () => {
  // A hermetic OVERDECK_HOME before any module computes its config path.
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.OVERDECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6434-isolation-home-'));
  const state = { paths: [] as string[], calls: [] as Array<{ name: string; path: string }> };
  const names = ['readFile', 'open', 'access', 'stat', 'lstat', 'readdir', 'readFileSync', 'existsSync', 'statSync', 'openSync', 'readdirSync', 'accessSync', 'createReadStream'];
  /** The module with each path-taking read wrapped to record its path (and the function used), then call through. */
  const wrap = <T extends Record<string, unknown>>(real: T): T => {
    const wrapped: Record<string, unknown> = { ...real };
    for (const name of names) {
      const original = real[name];
      if (typeof original !== 'function') continue;
      wrapped[name] = (target: unknown, ...rest: unknown[]) => {
        state.paths.push(String(target));
        state.calls.push({ name, path: String(target) });
        return (original as (...args: unknown[]) => unknown).call(real, target, ...rest);
      };
    }
    return wrapped as T;
  };
  return { recorded: state, spyFs: wrap };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const wrapped = spyFs(real);
  return { ...wrapped, default: wrapped };
});
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const wrapped = spyFs(real);
  return { ...wrapped, default: wrapped };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const wrapped = spyFs(real);
  return { ...wrapped, default: wrapped };
});
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const wrapped = spyFs(real);
  return { ...wrapped, default: wrapped };
});

import {
  readAntigravityAuthStatus,
  resolveAntigravityCredential,
  type AntigravityAuthDeps,
} from '../../../src/lib/antigravity-auth.js';
import type { AntigravityAuthSetting } from '../../../src/lib/config-yaml/schema.js';
import { antigravityCollector } from '../../../src/lib/plan-usage/antigravity.js';
import { fakeContext } from '../../../src/lib/plan-usage/__tests__/helpers/collector-context.js';

const root = mkdtempSync(join(tmpdir(), 'pan-6434-isolation-'));
const home = join(root, 'home');
const geminiDir = join(root, 'isolated-gemini');

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (process.env.OVERDECK_HOME) rmSync(process.env.OVERDECK_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  recorded.paths.length = 0;
  recorded.calls.length = 0;
});

/** The CLI's own keyring marker (D8): in the data folder on Linux, else under the test's temp home. */
const CLI_KEYRING_MARKER_PATH = join(
  process.platform === 'linux' ? geminiDir : join(home, '.gemini'),
  'antigravity-cli', 'cache', 'antigravity-keyring-unavailable',
);
/** The link that Overdeck makes for agy's own commands on Linux. Below it lies the sign-in, so only the link itself is allowed. */
const AGY_HOME_LINK = join(process.env.OVERDECK_HOME!, 'antigravity-home', '.gemini');
/** Exact paths and the only functions that may touch them. None of these functions reads a file. */
const LOOKED_AT: Readonly<Record<string, readonly string[]>> = {
  [CLI_KEYRING_MARKER_PATH]: ['stat', 'lstat'],
  [AGY_HOME_LINK]: ['lstat'],
};

function deps(setting: AntigravityAuthSetting | undefined, signedIn: boolean, google?: string): AntigravityAuthDeps {
  return {
    env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    loadSetting: async () => setting,
    loadApiKeys: async () => (google ? { google } : {}),
    checkSignIn: async () => signedIn,
    geminiDir,
    home,
  };
}

function assertIsolated(calls: ReadonlyArray<{ name: string; path: string }>): void {
  for (const { name, path } of calls) {
    const allowed = LOOKED_AT[path];
    if (allowed) {
      expect(allowed, path).toContain(name);
      continue;
    }
    expect(path.split(sep)).not.toContain('.gemini');
    expect(path.startsWith(join(homedir(), '.gemini'))).toBe(false);
    expect(path.startsWith(join(home, '.gemini'))).toBe(false);
    if (path.startsWith(geminiDir + sep)) expect(path).toBe(join(geminiDir, 'antigravity-cli', 'settings.json'));
  }
}

describe('Antigravity credential isolation (PAN-6434 NFR-1)', () => {
  it('records the paths the resolver opens (the spies see real reads)', async () => {
    await resolveAntigravityCredential({ ...deps('agent-platform', false), env: {} }).catch(() => undefined);
    expect(recorded.paths).toContain(join(geminiDir, 'antigravity-cli', 'settings.json'));
    assertIsolated(recorded.calls);
  });

  it.each([
    ['automatic, signed in', undefined, true],
    ['automatic, signed out, key', undefined, false],
    ['automatic, signed out, no key', undefined, false],
    ['google-sign-in', 'google-sign-in', true],
    ['api-key', 'api-key', false],
    ['agent-platform', 'agent-platform', false],
  ] as const)('resolveAntigravityCredential (%s) opens no agy credential file', async (label, setting, signedIn) => {
    const google = label.includes('no key') ? undefined : 'test-gemini-key';
    await resolveAntigravityCredential(deps(setting, signedIn, google)).catch(() => undefined);
    await readAntigravityAuthStatus(deps(setting, signedIn, google));
    assertIsolated(recorded.calls);
  });

  it('the usage collector runs only agy login --status and agy usage --json, and opens no agy credential file', async () => {
    const argv: string[][] = [];
    const ctx = fakeContext({
      resolveBinary: vi.fn(async () => '/usr/local/bin/agy'),
      execFile: vi.fn(async (_file: string, args: readonly string[]) => {
        argv.push([...args]);
        if (args[0] === 'login') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: JSON.stringify({ command: { data: { groups: [] } } }), stderr: '' };
      }),
    });
    await antigravityCollector.collect(ctx);
    expect(argv.length).toBeGreaterThan(0);
    for (const args of argv) expect([['login', '--status'], ['usage', '--json']]).toContainEqual(args);
    assertIsolated(recorded.calls);
  });

  it('looks for the keyring marker of the CLI, and only through stat or lstat (PAN-6468 D8, ac5)', async () => {
    await expect(resolveAntigravityCredential(deps(undefined, false, 'test-gemini-key'))).rejects.toThrow('Antigravity needs a Google sign-in.');
    expect(recorded.paths).toContain(CLI_KEYRING_MARKER_PATH);
    assertIsolated(recorded.calls);
  });

  it.each([
    ['the marker is read', 'readFile', CLI_KEYRING_MARKER_PATH],
    ['the link is followed', 'stat', AGY_HOME_LINK],
    ['the sign-in is opened through the link', 'open', join(AGY_HOME_LINK, 'antigravity-cli', 'antigravity-oauth-token')],
    ['the sign-in is looked at in the data folder', 'lstat', join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token')],
  ])('the check fails when %s', (_label, name, path) => {
    expect(() => assertIsolated([{ name, path }])).toThrow();
  });
});
