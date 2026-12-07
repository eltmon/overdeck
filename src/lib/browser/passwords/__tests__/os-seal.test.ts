import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbusModule } from '../../cookie-import/linux-secret-service.js';
import type { KeyRead, KeyWrite, OsKeyStore } from '../key-store.js';
import { FAILURE_HOLD_MS, createOsSeal, homeTagOf, type OsSealDeps } from '../os-seal.js';
import { darwinKeyStore } from '../os-seal-darwin.js';
import { windowsKeyStore } from '../os-seal-windows.js';
import type { ProcessResult, RunProcess } from '../run-process.js';

// PAN-6046 (PRD WI-3, D-3, NFR-5): no test touches a real key store, Keychain or D-Bus; every
// process and bus is injected. Keys are random bytes made at runtime.

const KEY = Buffer.alloc(32, 7);

/** An in-memory key store that counts its calls. */
function memoryStore(initial: Buffer | null = null, behaviour: { read?: KeyRead; write?: KeyWrite } = {}) {
  let stored = initial;
  const calls = { read: 0, write: 0 };
  const store: OsKeyStore = {
    read: async () => {
      calls.read += 1;
      if (behaviour.read) return behaviour.read;
      return stored ? { ok: true, key: Buffer.from(stored) } : { ok: false, reason: 'absent' };
    },
    write: async (key) => {
      calls.write += 1;
      if (behaviour.write) return behaviour.write;
      stored = Buffer.from(key);
      return { ok: true };
    },
  };
  return { store, calls, stored: () => stored };
}

const base = (overrides: Partial<OsSealDeps> = {}): OsSealDeps => ({
  platform: 'linux',
  passwordsDir: '/nowhere/passwords',
  homeTag: 'abc123',
  machine: 'box-7',
  hasVaultFiles: async () => false,
  randomKey: () => Buffer.from(KEY),
  ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createOsSeal key loading', () => {
  it('touches nothing until availability() is called', () => {
    const { store, calls } = memoryStore();
    createOsSeal(base({ keyStore: store }));
    expect(calls).toEqual({ read: 0, write: 0 });
  });

  it('creates and stores a key once when there is no key and no vault, even for concurrent calls', async () => {
    const { store, calls, stored } = memoryStore();
    const seal = createOsSeal(base({ keyStore: store }));
    expect(await Promise.all([seal.availability(), seal.availability()])).toEqual([{ available: true }, { available: true }]);
    expect(calls.write).toBe(1);
    expect(stored()?.equals(KEY)).toBe(true);
    // Cached for the server's life: no further reads.
    const reads = calls.read;
    await seal.availability();
    expect(calls.read).toBe(reads);
  });

  it('answers keyLost and writes nothing when a vault exists but the key does not', async () => {
    const { store, calls } = memoryStore();
    const seal = createOsSeal(base({ keyStore: store, hasVaultFiles: async () => true }));
    expect(await seal.availability()).toMatchObject({ available: false, reason: 'keyLost' });
    expect(calls.write).toBe(0);
  });

  it('finds a vault file on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pan-6046-seal-'));
    try {
      await writeFile(join(dir, 'default.vault.json'), '{}');
      const { store, calls } = memoryStore();
      const seal = createOsSeal(base({ keyStore: store, passwordsDir: dir, hasVaultFiles: undefined }));
      expect(await seal.availability()).toMatchObject({ reason: 'keyLost' });
      expect(calls.write).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('answers noKeyStore when the key does not read back after create', async () => {
    const { store } = memoryStore(null, { write: { ok: true } });
    expect(await createOsSeal(base({ keyStore: store })).availability()).toMatchObject({ reason: 'noKeyStore' });
  });

  it('maps a locked store to keyStoreLocked and an undecodable key to keyLost, with the machine in the message', async () => {
    const locked = memoryStore(null, { read: { ok: false, reason: 'locked' } });
    const answer = await createOsSeal(base({ keyStore: locked.store })).availability();
    expect(answer).toMatchObject({ available: false, reason: 'keyStoreLocked' });
    expect(answer.available === false && answer.message).toContain('box-7');
    const garbled = memoryStore(null, { read: { ok: false, reason: 'unreadable' } });
    expect(await createOsSeal(base({ keyStore: garbled.store })).availability()).toMatchObject({ reason: 'keyLost' });
  });

  it('holds a failure for 30 s before asking the key store again', async () => {
    vi.useFakeTimers();
    const { store, calls } = memoryStore(null, { read: { ok: false, reason: 'locked' } });
    const seal = createOsSeal(base({ keyStore: store }));
    await seal.availability();
    await seal.availability();
    expect(calls.read).toBe(1);
    await vi.advanceTimersByTimeAsync(FAILURE_HOLD_MS);
    await seal.availability();
    expect(calls.read).toBe(2);
  });

  it('answers unsupportedPlatform elsewhere and uses an injected key without a store', async () => {
    expect(await createOsSeal(base({ platform: 'aix' })).availability()).toMatchObject({ reason: 'unsupportedPlatform' });
    const seal = createOsSeal(base({ platform: 'aix', keyProvider: () => KEY }));
    expect(await seal.availability()).toEqual({ available: true });
  });
});

describe('Linux key store through os-seal', () => {
  const ITEM = '/org/freedesktop/secrets/collection/login/3';

  function lockedDbus(): DbusModule {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const service = {
      OpenSession: async () => [{}, '/org/freedesktop/secrets/session/1'],
      SearchItems: async () => [[], [ITEM]],
      Unlock: async () => [[], '/org/freedesktop/secrets/prompt/p1'],
    };
    const prompt = {
      Prompt: async () => queueMicrotask(() => listeners.get('Completed')?.(true, {})),
      on: (signal: string, listener: (...args: unknown[]) => void) => listeners.set(signal, listener),
      removeListener: (signal: string) => listeners.delete(signal),
    };
    return {
      sessionBus: () => ({
        getProxyObject: async (_name: string, path: string) => ({
          getInterface: () => (path.includes('/prompt/') ? prompt : service),
        }),
        disconnect: () => undefined,
      }),
      Variant: class {},
    };
  }

  it('answers noKeyStore with no session bus', async () => {
    const seal = createOsSeal(base({ linux: { env: {}, uid: 1000, exists: async () => false } }));
    expect(await seal.availability()).toMatchObject({ available: false, reason: 'noKeyStore' });
  });

  it('answers keyStoreLocked when the unlock prompt is dismissed', async () => {
    const dbus = lockedDbus();
    const seal = createOsSeal(
      base({ linux: { env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }, loadDbus: async () => dbus } }),
    );
    expect(await seal.availability()).toMatchObject({ available: false, reason: 'keyStoreLocked' });
  });
});

describe('macOS key store', () => {
  it('reads the key with find-generic-password and creates it with security -i on stdin only', async () => {
    const runs: { command: string; args: readonly string[]; stdin: string }[] = [];
    let stored: string | null = null;
    const run: RunProcess = async (command, args, stdin) => {
      runs.push({ command, args, stdin: stdin.toString('utf8') });
      if (args[0] === 'find-generic-password') {
        return stored ? { code: 0, stdout: `${stored}\n` } : { code: 44, stdout: '' };
      }
      const match = /-w (\S+)\n$/.exec(stdin.toString('utf8'));
      stored = match?.[1] ?? null;
      return { code: 0, stdout: '' };
    };
    const seal = createOsSeal(base({ platform: 'darwin', run, keyStore: undefined }));
    expect(await seal.availability()).toEqual({ available: true });

    const encoded = KEY.toString('base64');
    const create = runs.find((entry) => entry.args[0] === '-i')!;
    expect(create.command).toBe('security');
    expect(create.stdin).toBe(
      `add-generic-password -U -s overdeck-browser-passwords -a master-key-abc123 -w ${encoded}\n`,
    );
    for (const entry of runs) {
      expect(entry.args.some((arg) => arg.includes(encoded))).toBe(false);
    }
    expect(runs[0]!.args).toEqual(['find-generic-password', '-s', 'overdeck-browser-passwords', '-a', 'master-key-abc123', '-w']);
  });

  it('maps denial and timeout to locked, and a missing binary to unavailable', async () => {
    const answer = (result: ProcessResult) => darwinKeyStore({ homeTag: 't', run: async () => result }).read();
    expect(await answer({ code: 51, stdout: '' })).toEqual({ ok: false, reason: 'locked' });
    expect(await answer({ code: null, stdout: '' })).toEqual({ ok: false, reason: 'locked' });
    expect(await answer({ code: 1, stdout: '' })).toEqual({ ok: false, reason: 'unavailable' });
    expect(await answer({ code: 0, stdout: 'not-a-key' })).toEqual({ ok: false, reason: 'unreadable' });
    const missing = darwinKeyStore({ homeTag: 't', run: () => Promise.reject(new Error('ENOENT')) });
    expect(await missing.read()).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('Windows key store', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6046-dpapi-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // A stand-in for DPAPI: "protect" reverses the base64 text, "unprotect" reverses it back.
  const fakeDpapi: RunProcess = async (_command, args, stdin) => {
    const script = args.at(-1)!;
    const input = stdin.toString('utf8').trim();
    const reversed = [...input].reverse().join('');
    if (script.includes('::Protect(')) return { code: 0, stdout: reversed };
    if (script.includes('::Unprotect(')) return { code: 0, stdout: reversed };
    return { code: 1, stdout: '' };
  };

  it('writes a protected blob with mode 0600 and reads the key back through it', async () => {
    const store = windowsKeyStore({ passwordsDir: dir, run: fakeDpapi, env: { SystemRoot: 'C:\\Windows' } });
    expect(await store.read()).toEqual({ ok: false, reason: 'absent' });
    expect(await store.write(KEY)).toEqual({ ok: true });
    const blob = await readFile(join(dir, 'master-key.dpapi'), 'utf8');
    expect(blob).not.toContain(KEY.toString('base64'));
    expect((await stat(join(dir, 'master-key.dpapi'))).mode & 0o777).toBe(0o600);
    const read = await store.read();
    expect(read.ok && read.key.equals(KEY)).toBe(true);
  });

  it('answers unreadable when the blob no longer opens', async () => {
    await writeFile(join(dir, 'master-key.dpapi'), 'stale');
    const store = windowsKeyStore({ passwordsDir: dir, run: async () => ({ code: 1, stdout: '' }), env: {} });
    expect(await store.read()).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('seal and unseal', () => {
  const ready = async () => {
    const seal = createOsSeal(base({ keyProvider: () => KEY }));
    await seal.availability();
    return seal;
  };

  it('opens a value only under the binding it was sealed for', async () => {
    const seal = await ready();
    const secret = ['pass', 'word', '1'].join('-');
    const sealed = seal.seal(['password', 'a', 'https://x.test'], secret);
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(sealed).not.toContain(secret);
    expect(seal.unseal(['password', 'a', 'https://x.test'], sealed)).toBe(secret);
    expect(seal.unseal(['password', 'b', 'https://x.test'], sealed)).toBeNull();
    expect(seal.unseal(['note', 'a', 'https://x.test'], sealed)).toBeNull();
    expect(seal.unseal(['password', 'a', 'https://y.test'], sealed)).toBeNull();
  });

  it('refuses a damaged value or another key', async () => {
    const seal = await ready();
    const sealed = seal.seal(['index', '', ''], '{}');
    const bytes = Buffer.from(sealed.slice(3), 'base64');
    bytes[bytes.length - 1] ^= 1;
    expect(seal.unseal(['index', '', ''], `v1.${bytes.toString('base64')}`)).toBeNull();
    const other = createOsSeal(base({ keyProvider: () => Buffer.alloc(32, 9) }));
    await other.availability();
    expect(other.unseal(['index', '', ''], sealed)).toBeNull();
  });

  it('will not seal before a key is loaded', () => {
    const seal = createOsSeal(base({ keyProvider: () => KEY }));
    expect(() => seal.seal(['index', '', ''], '{}')).toThrow(/not loaded/);
    expect(seal.unseal(['index', '', ''], 'v1.AAAA')).toBeNull();
  });

  it('tags each Overdeck home differently', () => {
    expect(homeTagOf('/home/a/.overdeck/browser')).toMatch(/^[0-9a-f]{16}$/);
    expect(homeTagOf('/home/a/.overdeck/browser')).not.toBe(homeTagOf('/tmp/test-home/browser'));
  });
});
