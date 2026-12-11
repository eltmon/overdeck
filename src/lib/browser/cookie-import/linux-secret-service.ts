/**
 * Linux Secret Service reader for Chromium cookie keys (PAN-6045 D-3, PRD §5.5).
 *
 * Chromium on Linux encrypts `v11` cookie values with a key it keeps in the Secret Service
 * (GNOME Keyring or KWallet's Secret Service interface), under the attribute
 * `application=<app>`. This module reads that secret over D-Bus with `dbus-next` (pure
 * JavaScript, loaded with a dynamic import so macOS and Windows never load it):
 *
 *   1. Find the session bus: `DBUS_SESSION_BUS_ADDRESS`, else `/run/user/<uid>/bus`.
 *   2. `OpenSession('plain')`, then `SearchItems({ application })`.
 *   3. If every match is locked, `Unlock` them; a prompt path other than `/` is shown with
 *      `Prompt('')`, and the reader waits up to 60 s for `Completed`.
 *   4. `GetSecrets` and take the first non-empty secret.
 *
 * It never logs, and its results and errors never carry the secret: callers derive key bytes
 * from it and drop it. The bus is disconnected on every path.
 *
 * PAN-6046 (D-3) adds `readLinuxSecretByAttributes` and `writeLinuxSecret`, which keep the saved-
 * password master key: `ReadAlias('default')`, an unlock of that collection when it is locked,
 * then `Collection.CreateItem(properties, secret, replace = true)`.
 */
import { access } from 'node:fs/promises';

export type LinuxSecretFailure = 'keychainItemMissing' | 'needsKeychainApproval' | 'keychainUnavailable';

export type LinuxSecretResult =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly reason: LinuxSecretFailure };

/** The slice of a dbus-next interface proxy this reader calls. */
interface DbusInterface {
  readonly [method: string]: unknown;
  on?: (signal: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (signal: string, listener: (...args: unknown[]) => void) => void;
}

interface DbusProxyObject {
  getInterface(name: string): DbusInterface;
}

export interface DbusBus {
  getProxyObject(name: string, path: string): Promise<DbusProxyObject>;
  disconnect(): void;
  /** A connection failure arrives as an `error` event; unhandled, it would crash the server. */
  on?: (event: 'error', listener: (cause: unknown) => void) => void;
}

/** The slice of the `dbus-next` module this reader uses. */
export interface DbusModule {
  sessionBus(options: { readonly busAddress: string }): DbusBus;
  readonly Variant: new (signature: string, value: unknown) => unknown;
}

export interface LinuxSecretDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly uid?: number;
  readonly exists?: (path: string) => Promise<boolean>;
  readonly loadDbus?: () => Promise<DbusModule>;
}

export const SECRET_SERVICE_PROMPT_TIMEOUT_MS = 60_000;

const SECRETS_NAME = 'org.freedesktop.secrets';
const SECRETS_PATH = '/org/freedesktop/secrets';
const SERVICE_INTERFACE = 'org.freedesktop.Secret.Service';
const PROMPT_INTERFACE = 'org.freedesktop.Secret.Prompt';

const defaultExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const defaultLoadDbus = async (): Promise<DbusModule> => {
  const loaded = (await import('dbus-next')) as unknown as { default?: DbusModule } & DbusModule;
  return loaded.default ?? loaded;
};

/** The session bus address, or null when there is none. */
export async function sessionBusAddress(deps: LinuxSecretDeps = {}): Promise<string | null> {
  const env = deps.env ?? process.env;
  if (env.DBUS_SESSION_BUS_ADDRESS) return env.DBUS_SESSION_BUS_ADDRESS;
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) return null;
  const socket = `/run/user/${uid}/bus`;
  return (await (deps.exists ?? defaultExists)(socket)) ? `unix:path=${socket}` : null;
}

class SecretServiceFailure extends Error {
  constructor(readonly reason: LinuxSecretFailure) {
    super(reason);
  }
}

const method = (iface: DbusInterface, name: string) => {
  const fn = iface[name];
  if (typeof fn !== 'function') throw new SecretServiceFailure('keychainUnavailable');
  return (...args: unknown[]) => Promise.resolve((fn as (...a: unknown[]) => unknown).apply(iface, args));
};

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/** Shows a prompt and waits for `Completed`; false when it is dismissed or times out. */
async function completePrompt(bus: DbusBus, promptPath: string): Promise<boolean> {
  const prompt = (await bus.getProxyObject(SECRETS_NAME, promptPath)).getInterface(PROMPT_INTERFACE);
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      prompt.removeListener?.('Completed', onCompleted);
      resolve(value);
    };
    const onCompleted = (...args: unknown[]) => finish(args[0] === false);
    const timer = setTimeout(() => finish(false), SECRET_SERVICE_PROMPT_TIMEOUT_MS);
    prompt.on?.('Completed', onCompleted);
    method(prompt, 'Prompt')('').catch((cause: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      prompt.removeListener?.('Completed', onCompleted);
      reject(cause);
    });
  });
}

const secretBytes = (value: unknown): string | null => {
  // GetSecrets → { [item]: [session, parameters, value, contentType] }.
  if (!Array.isArray(value)) return null;
  const bytes: unknown = value[2];
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  return Buffer.from(bytes).toString('utf8');
};

/** One lookup's outcome before a caller maps it to its own reasons. */
type Lookup =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly reason: 'absent' | 'locked' | 'empty' | 'unavailable' };

async function openSession(service: DbusInterface, dbus: DbusModule): Promise<string | null> {
  const opened = await method(service, 'OpenSession')('plain', new dbus.Variant('s', ''));
  const session = Array.isArray(opened) ? opened[1] : undefined;
  return typeof session === 'string' ? session : null;
}

async function lookupOnBus(bus: DbusBus, dbus: DbusModule, attributes: Readonly<Record<string, string>>): Promise<Lookup> {
  const service = (await bus.getProxyObject(SECRETS_NAME, SECRETS_PATH)).getInterface(SERVICE_INTERFACE);
  const session = await openSession(service, dbus);
  if (session === null) return { ok: false, reason: 'unavailable' };

  const found = await method(service, 'SearchItems')({ ...attributes });
  const unlocked = stringArray(Array.isArray(found) ? found[0] : undefined);
  const locked = stringArray(Array.isArray(found) ? found[1] : undefined);
  let items = unlocked;
  if (items.length === 0) {
    if (locked.length === 0) return { ok: false, reason: 'absent' };
    const unlockResult = await method(service, 'Unlock')(locked);
    items = stringArray(Array.isArray(unlockResult) ? unlockResult[0] : undefined);
    const promptPath = Array.isArray(unlockResult) ? unlockResult[1] : undefined;
    if (items.length === 0) {
      if (typeof promptPath !== 'string' || promptPath === '/') return { ok: false, reason: 'locked' };
      if (!(await completePrompt(bus, promptPath))) return { ok: false, reason: 'locked' };
      items = locked;
    }
  }

  const secrets = await method(service, 'GetSecrets')(items, session);
  if (typeof secrets !== 'object' || secrets === null) return { ok: false, reason: 'empty' };
  for (const item of items) {
    const secret = secretBytes((secrets as Record<string, unknown>)[item]);
    if (secret !== null) return { ok: true, secret };
  }
  // Unlocking succeeded but the items still came back locked or empty.
  return { ok: false, reason: locked.length > 0 && unlocked.length === 0 ? 'locked' : 'empty' };
}

/**
 * Opens the session bus, runs `work` on it and disconnects. Rejects with `SecretServiceFailure`
 * when there is no bus, `dbus-next` cannot load, or the connection fails.
 */
async function withSessionBus<A>(deps: LinuxSecretDeps, work: (bus: DbusBus, dbus: DbusModule) => Promise<A>): Promise<A> {
  const busAddress = await sessionBusAddress(deps);
  if (busAddress === null) throw new SecretServiceFailure('keychainUnavailable');
  let dbus: DbusModule;
  try {
    dbus = await (deps.loadDbus ?? defaultLoadDbus)();
  } catch {
    throw new SecretServiceFailure('keychainUnavailable');
  }
  let bus: DbusBus | null = null;
  try {
    const opened = dbus.sessionBus({ busAddress });
    bus = opened;
    // Calls queued on a bus that never connects would wait forever; its error event ends the read.
    const failed = new Promise<never>((_resolve, reject) => {
      opened.on?.('error', () => reject(new SecretServiceFailure('keychainUnavailable')));
    });
    return await Promise.race([work(opened, dbus), failed]);
  } finally {
    try {
      bus?.disconnect();
    } catch {
      // Already closed.
    }
  }
}

/**
 * Reads the Secret Service secret Chromium stored for `application` (e.g. `chrome`).
 * Never rejects: a missing bus, a refused connection or any D-Bus error is `keychainUnavailable`.
 */
export async function readLinuxSecret(application: string, deps: LinuxSecretDeps = {}): Promise<LinuxSecretResult> {
  try {
    const found = await withSessionBus(deps, (bus, dbus) => lookupOnBus(bus, dbus, { application }));
    if (found.ok) return found;
    if (found.reason === 'locked') return { ok: false, reason: 'needsKeychainApproval' };
    if (found.reason === 'unavailable') return { ok: false, reason: 'keychainUnavailable' };
    return { ok: false, reason: 'keychainItemMissing' };
  } catch (cause) {
    return { ok: false, reason: cause instanceof SecretServiceFailure ? cause.reason : 'keychainUnavailable' };
  }
}

// ── Overdeck's own secrets (PAN-6046 PRD D-3) ─────────────────────────────

/**
 * A lookup by attributes, for a secret Overdeck stores itself. Only `absent` means no item
 * matched: a locked keyring is `locked`, and a matched item that gave no secret is `unavailable`,
 * so a caller never mistakes either for a missing key.
 */
export type LinuxSecretLookup =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly reason: 'absent' | 'locked' | 'unavailable' };

/** Reads the first secret whose item has every attribute in `attributes`. Never rejects. */
export async function readLinuxSecretByAttributes(
  attributes: Readonly<Record<string, string>>,
  deps: LinuxSecretDeps = {},
): Promise<LinuxSecretLookup> {
  try {
    const found = await withSessionBus(deps, (bus, dbus) => lookupOnBus(bus, dbus, attributes));
    if (found.ok) return found;
    return { ok: false, reason: found.reason === 'empty' ? 'unavailable' : found.reason };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

const COLLECTION_INTERFACE = 'org.freedesktop.Secret.Collection';
const ITEM_LABEL = 'org.freedesktop.Secret.Item.Label';
const ITEM_ATTRIBUTES = 'org.freedesktop.Secret.Item.Attributes';

async function createOnBus(
  bus: DbusBus,
  dbus: DbusModule,
  attributes: Readonly<Record<string, string>>,
  label: string,
  secret: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'locked' | 'unavailable' }> {
  const service = (await bus.getProxyObject(SECRETS_NAME, SECRETS_PATH)).getInterface(SERVICE_INTERFACE);
  const session = await openSession(service, dbus);
  if (session === null) return { ok: false, reason: 'unavailable' };
  const collectionPath = await method(service, 'ReadAlias')('default');
  if (typeof collectionPath !== 'string' || collectionPath === '/') return { ok: false, reason: 'unavailable' };

  // A locked default collection asks the user first (the prompt shows on the server's screen).
  const unlockResult = await method(service, 'Unlock')([collectionPath]);
  const unlocked = stringArray(Array.isArray(unlockResult) ? unlockResult[0] : undefined);
  const unlockPrompt = Array.isArray(unlockResult) ? unlockResult[1] : undefined;
  if (!unlocked.includes(collectionPath)) {
    if (typeof unlockPrompt !== 'string' || unlockPrompt === '/') return { ok: false, reason: 'locked' };
    if (!(await completePrompt(bus, unlockPrompt))) return { ok: false, reason: 'locked' };
  }

  const collection = (await bus.getProxyObject(SECRETS_NAME, collectionPath)).getInterface(COLLECTION_INTERFACE);
  const properties = {
    [ITEM_LABEL]: new dbus.Variant('s', label),
    [ITEM_ATTRIBUTES]: new dbus.Variant('a{ss}', { ...attributes }),
  };
  // Secret struct (oayays): session, parameters, value, content type.
  const created = await method(collection, 'CreateItem')(
    properties,
    [session, Buffer.alloc(0), Buffer.from(secret, 'utf8'), 'text/plain'],
    true,
  );
  const createPrompt = Array.isArray(created) ? created[1] : undefined;
  if (typeof createPrompt === 'string' && createPrompt !== '/' && !(await completePrompt(bus, createPrompt))) {
    return { ok: false, reason: 'locked' };
  }
  return { ok: true };
}

/**
 * Stores `secret` in the default collection under `attributes`, replacing an item with the same
 * attributes. Never rejects; a dismissed unlock prompt is `locked`, anything else that fails is
 * `unavailable`. Callers read the secret back to confirm it.
 */
export async function writeLinuxSecret(
  attributes: Readonly<Record<string, string>>,
  label: string,
  secret: string,
  deps: LinuxSecretDeps = {},
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'locked' | 'unavailable' }> {
  try {
    return await withSessionBus(deps, (bus, dbus) => createOnBus(bus, dbus, attributes, label, secret));
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}
