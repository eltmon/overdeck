import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SECRET_SERVICE_PROMPT_TIMEOUT_MS,
  readLinuxSecret,
  readLinuxSecretByAttributes,
  sessionBusAddress,
  writeLinuxSecret,
  type DbusModule,
} from '../linux-secret-service.js';

// PAN-6045 D-3: the Secret Service reader over a fake dbus-next module.

// Built at runtime so no secret-looking literal sits in the source.
const SECRET = ['fixture', 'secret', 'service'].join('-');
const ITEM = '/org/freedesktop/secrets/collection/login/7';
const COLLECTION = '/org/freedesktop/secrets/collection/login';

interface FakeOptions {
  readonly unlocked?: string[];
  readonly locked?: string[];
  /** What the unlock prompt does after `Prompt('')`: emit Completed(dismissed), or nothing. */
  readonly prompt?: { readonly dismissed: boolean } | 'never';
  readonly openSession?: () => Promise<unknown>;
  readonly emitBusError?: boolean;
  /** PAN-6046: what `ReadAlias('default')` answers (default: the login collection). */
  readonly alias?: string;
  /** PAN-6046: whether the default collection is already unlocked (default true). */
  readonly collectionUnlocked?: boolean;
  /** PAN-6046: GetSecrets answers an empty value. */
  readonly emptySecret?: boolean;
}

function fakeDbus(options: FakeOptions) {
  const disconnect = vi.fn();
  const calls: string[] = [];
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const service = {
    OpenSession: options.openSession ?? (async () => [{}, '/org/freedesktop/secrets/session/1']),
    SearchItems: async (attributes: unknown) => {
      calls.push(`SearchItems ${JSON.stringify(attributes)}`);
      return [options.unlocked ?? [], options.locked ?? []];
    },
    Unlock: async (paths: string[]) => {
      calls.push(`Unlock ${paths.join(',')}`);
      if (paths[0] === COLLECTION && options.collectionUnlocked !== false) return [paths, '/'];
      return [[], '/org/freedesktop/secrets/prompt/u1'];
    },
    GetSecrets: async (items: string[]) => {
      calls.push(`GetSecrets ${items.join(',')}`);
      const value = options.emptySecret ? new Uint8Array() : Buffer.from(SECRET);
      return Object.fromEntries(items.map((item) => [item, ['/s', new Uint8Array(), value, 'text/plain']]));
    },
    ReadAlias: async (name: string) => {
      calls.push(`ReadAlias ${name}`);
      return options.alias ?? COLLECTION;
    },
  };
  const created: unknown[][] = [];
  const collection = {
    CreateItem: async (...args: unknown[]) => {
      calls.push('CreateItem');
      created.push(args);
      return [`${COLLECTION}/9`, '/'];
    },
  };
  const prompt = {
    Prompt: async () => {
      calls.push('Prompt');
      if (options.prompt !== undefined && options.prompt !== 'never') {
        const { dismissed } = options.prompt;
        queueMicrotask(() => listeners.get('Completed')?.(dismissed, {}));
      }
    },
    on: (signal: string, listener: (...args: unknown[]) => void) => listeners.set(signal, listener),
    removeListener: (signal: string) => listeners.delete(signal),
  };
  let busErrorListener: ((cause: unknown) => void) | undefined;
  const bus = {
    getProxyObject: async (_name: string, path: string) => {
      if (options.emitBusError) {
        busErrorListener?.(new Error('connect ECONNREFUSED'));
        return new Promise<never>(() => undefined);
      }
      return {
        getInterface: (name: string) =>
          name === 'org.freedesktop.Secret.Prompt' && path.includes('/prompt/')
            ? prompt
            : name === 'org.freedesktop.Secret.Collection'
              ? collection
              : service,
      };
    },
    disconnect,
    on: (_event: 'error', listener: (cause: unknown) => void) => {
      busErrorListener = listener;
    },
  };
  const dbus: DbusModule = {
    sessionBus: () => bus,
    Variant: class {
      constructor(
        readonly signature: string,
        readonly value: unknown,
      ) {}
    },
  };
  return { dbus, disconnect, calls, created };
}

const withBus = (dbus: DbusModule) => ({
  env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
  loadDbus: async () => dbus,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sessionBusAddress', () => {
  it('prefers DBUS_SESSION_BUS_ADDRESS, then /run/user/<uid>/bus, else none', async () => {
    expect(await sessionBusAddress({ env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' } })).toBe('unix:path=/x');
    expect(await sessionBusAddress({ env: {}, uid: 1000, exists: async (path) => path === '/run/user/1000/bus' })).toBe(
      'unix:path=/run/user/1000/bus',
    );
    expect(await sessionBusAddress({ env: {}, uid: 1000, exists: async () => false })).toBeNull();
  });
});

describe('readLinuxSecret', () => {
  it('reads the secret of an unlocked item and disconnects', async () => {
    const { dbus, disconnect, calls } = fakeDbus({ unlocked: [ITEM] });
    expect(await readLinuxSecret('chrome', withBus(dbus))).toEqual({ ok: true, secret: SECRET });
    expect(calls).toEqual(['SearchItems {"application":"chrome"}', `GetSecrets ${ITEM}`]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('answers keychainItemMissing when no item matches', async () => {
    const { dbus, disconnect } = fakeDbus({});
    expect(await readLinuxSecret('chrome', withBus(dbus))).toEqual({ ok: false, reason: 'keychainItemMissing' });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('answers needsKeychainApproval when the unlock prompt is dismissed', async () => {
    const { dbus, disconnect, calls } = fakeDbus({ locked: [ITEM], prompt: { dismissed: true } });
    expect(await readLinuxSecret('chrome', withBus(dbus))).toEqual({ ok: false, reason: 'needsKeychainApproval' });
    expect(calls).toContain('Prompt');
    expect(calls.some((call) => call.startsWith('GetSecrets'))).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('reads the secret after the unlock prompt completes', async () => {
    const { dbus, disconnect } = fakeDbus({ locked: [ITEM], prompt: { dismissed: false } });
    expect(await readLinuxSecret('chrome', withBus(dbus))).toEqual({ ok: true, secret: SECRET });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('gives up on an unanswered prompt after 60 s', async () => {
    vi.useFakeTimers();
    const { dbus, disconnect } = fakeDbus({ locked: [ITEM], prompt: 'never' });
    const result = readLinuxSecret('chrome', withBus(dbus));
    await vi.advanceTimersByTimeAsync(SECRET_SERVICE_PROMPT_TIMEOUT_MS - 1);
    expect(disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: false, reason: 'needsKeychainApproval' });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('answers keychainUnavailable with no session bus, without loading dbus-next', async () => {
    const loadDbus = vi.fn();
    expect(await readLinuxSecret('chrome', { env: {}, uid: 1000, exists: async () => false, loadDbus })).toEqual({
      ok: false,
      reason: 'keychainUnavailable',
    });
    expect(loadDbus).not.toHaveBeenCalled();
  });

  it('answers keychainUnavailable when the bus fails to connect or a call fails, and still disconnects', async () => {
    const broken = fakeDbus({ unlocked: [ITEM], emitBusError: true });
    expect(await readLinuxSecret('chrome', withBus(broken.dbus))).toEqual({ ok: false, reason: 'keychainUnavailable' });
    expect(broken.disconnect).toHaveBeenCalledTimes(1);

    const refusing = fakeDbus({
      unlocked: [ITEM],
      openSession: async () => {
        throw new Error('org.freedesktop.DBus.Error.ServiceUnknown');
      },
    });
    expect(await readLinuxSecret('chrome', withBus(refusing.dbus))).toEqual({ ok: false, reason: 'keychainUnavailable' });
    expect(refusing.disconnect).toHaveBeenCalledTimes(1);
  });

  it('answers keychainUnavailable when dbus-next cannot load', async () => {
    const loadDbus = async (): Promise<DbusModule> => {
      throw new Error('Cannot find module');
    };
    expect(await readLinuxSecret('chrome', { ...withBus(fakeDbus({}).dbus), loadDbus })).toEqual({
      ok: false,
      reason: 'keychainUnavailable',
    });
  });
});

// PAN-6046 D-3: the saved-password master key lives under Overdeck's own attributes.
const ATTRIBUTES = { application: 'overdeck', purpose: 'browser-passwords', home: 'abc123' };

describe('readLinuxSecretByAttributes', () => {
  it('reads by every attribute', async () => {
    const { dbus, calls } = fakeDbus({ unlocked: [ITEM] });
    expect(await readLinuxSecretByAttributes(ATTRIBUTES, withBus(dbus))).toEqual({ ok: true, secret: SECRET });
    expect(calls[0]).toBe(`SearchItems ${JSON.stringify(ATTRIBUTES)}`);
  });

  it('answers absent only when no item matches', async () => {
    expect(await readLinuxSecretByAttributes(ATTRIBUTES, withBus(fakeDbus({}).dbus))).toEqual({ ok: false, reason: 'absent' });
  });

  it('answers locked for a dismissed prompt and unavailable for an empty secret or no bus', async () => {
    const locked = fakeDbus({ locked: [ITEM], prompt: { dismissed: true } });
    expect(await readLinuxSecretByAttributes(ATTRIBUTES, withBus(locked.dbus))).toEqual({ ok: false, reason: 'locked' });
    const empty = fakeDbus({ unlocked: [ITEM], emptySecret: true });
    expect(await readLinuxSecretByAttributes(ATTRIBUTES, withBus(empty.dbus))).toEqual({ ok: false, reason: 'unavailable' });
    expect(await readLinuxSecretByAttributes(ATTRIBUTES, { env: {}, uid: 1000, exists: async () => false })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});

describe('writeLinuxSecret', () => {
  it('creates an item in the default collection with the label, attributes and secret, replacing', async () => {
    const { dbus, calls, created, disconnect } = fakeDbus({});
    expect(await writeLinuxSecret(ATTRIBUTES, 'Overdeck browser passwords', SECRET, withBus(dbus))).toEqual({ ok: true });
    expect(calls).toEqual(['ReadAlias default', `Unlock ${COLLECTION}`, 'CreateItem']);
    const [properties, secret, replace] = created[0]! as [Record<string, { signature: string; value: unknown }>, unknown[], boolean];
    expect(properties['org.freedesktop.Secret.Item.Label']).toMatchObject({ signature: 's', value: 'Overdeck browser passwords' });
    expect(properties['org.freedesktop.Secret.Item.Attributes']).toMatchObject({ signature: 'a{ss}', value: ATTRIBUTES });
    expect(secret[0]).toBe('/org/freedesktop/secrets/session/1');
    expect(Buffer.from(secret[2] as Buffer).toString('utf8')).toBe(SECRET);
    expect(secret[3]).toBe('text/plain');
    expect(replace).toBe(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('answers locked when the collection unlock prompt is dismissed', async () => {
    const { dbus, calls } = fakeDbus({ collectionUnlocked: false, prompt: { dismissed: true } });
    expect(await writeLinuxSecret(ATTRIBUTES, 'l', SECRET, withBus(dbus))).toEqual({ ok: false, reason: 'locked' });
    expect(calls).not.toContain('CreateItem');
  });

  it('creates after the collection unlock prompt completes', async () => {
    const { dbus, calls } = fakeDbus({ collectionUnlocked: false, prompt: { dismissed: false } });
    expect(await writeLinuxSecret(ATTRIBUTES, 'l', SECRET, withBus(dbus))).toEqual({ ok: true });
    expect(calls).toContain('CreateItem');
  });

  it('answers unavailable with no default collection or no bus', async () => {
    expect(await writeLinuxSecret(ATTRIBUTES, 'l', SECRET, withBus(fakeDbus({ alias: '/' }).dbus))).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await writeLinuxSecret(ATTRIBUTES, 'l', SECRET, { env: {}, uid: 1000, exists: async () => false })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});
