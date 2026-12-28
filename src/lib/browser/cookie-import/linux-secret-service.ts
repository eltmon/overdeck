/**
 * Linux Secret Service reader for Chromium cookie keys (PAN-6045 D-3, PRD §5.5).
 *
 * Chromium on Linux encrypts `v11` cookie values with a key it keeps in the Secret Service
 * (GNOME Keyring or KWallet's Secret Service interface), under the attribute
 * `application=<app>`. This module reads that secret over D-Bus with a small client of our own
 * (`session-bus.ts`):
 *
 *   1. Find the session bus: `DBUS_SESSION_BUS_ADDRESS` if it names a socket, else `/run/user/<uid>/bus`.
 *   2. `SearchItems({ application })`.
 *   3. If every match is locked, `Unlock` them; a prompt path other than `/` is shown with
 *      `Prompt('')`, and the reader waits up to 60 s for `Completed`.
 *   4. `OpenSession` with an encrypted session (`secret-session.ts`); `plain` only when the keyring itself
 *      answers that it cannot encrypt. Then `GetSecrets`, decrypt, and take the first non-empty secret.
 *
 * It logs one line, for a plain session, and its results and errors never carry the secret: callers derive key bytes
 * from it and drop it. The bus is disconnected on every path.
 *
 * PAN-6046 (D-3) adds `readLinuxSecretByAttributes` and `writeLinuxSecret`, which keep the saved-
 * password master key: `ReadAlias('default')`, an unlock of that collection when it is locked,
 * then `Collection.CreateItem(properties, secret, replace = true)`.
 */
import { access } from 'node:fs/promises';

import { createSecretSession, PLAIN_ALGORITHM, plainCipher, SESSION_ALGORITHM, type SecretCipher } from './secret-session.js';
import { sessionBusModule, SessionBusRefusal, socketPathOf } from './session-bus.js';

export type LinuxSecretFailure = 'keychainItemMissing' | 'needsKeychainApproval' | 'keychainUnavailable';

export type LinuxSecretResult =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly reason: LinuxSecretFailure };

/** The slice of a D-Bus interface proxy this reader calls. */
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

/** The slice of `session-bus.ts` this reader uses. */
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
/** One session in 256 has a shared number that keyrings count differently. The next one is another session with another key. */
const SESSION_TRIES = 4;

const SECRETS_NAME = 'org.freedesktop.secrets';
const SECRETS_PATH = '/org/freedesktop/secrets';
const SERVICE_INTERFACE = 'org.freedesktop.Secret.Service';
const PROMPT_INTERFACE = 'org.freedesktop.Secret.Prompt';

const defaultExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const defaultLoadDbus = async (): Promise<DbusModule> => sessionBusModule;

/** The session bus address, or null when there is none. */
export async function sessionBusAddress(deps: LinuxSecretDeps = {}): Promise<string | null> {
  const env = deps.env ?? process.env;
  if (env.DBUS_SESSION_BUS_ADDRESS && socketPathOf(env.DBUS_SESSION_BUS_ADDRESS)) return env.DBUS_SESSION_BUS_ADDRESS;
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

class UnusableSession extends SecretServiceFailure {}
/** The keyring answered that it cannot open an encrypted session. */
class EncryptionUnsupported extends SecretServiceFailure {}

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

const secretText = (value: unknown, cipher: SecretCipher): string | null => {
  // GetSecrets → { [item]: [session, parameters, value, contentType] }.
  if (!Array.isArray(value)) return null;
  const [, parameters, encrypted] = value as unknown[];
  if (!(encrypted instanceof Uint8Array) || encrypted.length === 0) return null;
  const secret = parameters instanceof Uint8Array ? cipher.decrypt(parameters, encrypted) : null;
  // There is a secret and it cannot be read, which is not the same as none.
  if (secret === null) throw new UnusableSession('keychainUnavailable');
  return secret.length > 0 ? secret.toString('utf8') : null;
};

/** One lookup's outcome before a caller maps it to its own reasons. */
type Lookup =
  | { readonly ok: true; readonly secret: string }
  | { readonly ok: false; readonly reason: 'absent' | 'locked' | 'empty' | 'unavailable' };

interface OpenedSession { readonly path: string; readonly cipher: SecretCipher }

/**
 * Runs `use` in an encrypted session. When that session is refused or cannot be used, in a new one. In a plain one only
 * when the keyring itself still answers that it cannot encrypt: no answer and a broken one never lead there.
 */
async function inSession<A>(service: DbusInterface, dbus: DbusModule, use: (session: OpenedSession) => Promise<A>): Promise<A> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await use(await openSession(service, dbus));
    } catch (error) {
      const isWorthAnother = error instanceof SessionBusRefusal || error instanceof UnusableSession || error instanceof EncryptionUnsupported;
      if (!isWorthAnother) throw error;
      if (tries < SESSION_TRIES) continue;
      if (!(error instanceof EncryptionUnsupported)) throw error;
      console.log('[browser] The keyring cannot encrypt on the session bus, so its secrets are read and written there as they are.');
      return use(await openPlainSession(service, dbus));
    }
  }
}

async function openSession(service: DbusInterface, dbus: DbusModule): Promise<OpenedSession> {
  const ours = createSecretSession();
  const opened = await method(service, 'OpenSession')(SESSION_ALGORITHM, new dbus.Variant('ay', ours.publicKey)).catch((error: unknown) => {
    throw error instanceof SessionBusRefusal && error.isUnsupported ? new EncryptionUnsupported('keychainUnavailable') : error;
  });
  const [output, path] = Array.isArray(opened) ? (opened as unknown[]) : [];
  const theirs = (output as { value?: unknown } | null | undefined)?.value;
  const cipher = theirs instanceof Uint8Array ? ours.cipherWith(theirs) : null;
  if (typeof path !== 'string' || !cipher) throw new UnusableSession('keychainUnavailable');
  return { path, cipher };
}

async function openPlainSession(service: DbusInterface, dbus: DbusModule): Promise<OpenedSession> {
  const opened = await method(service, 'OpenSession')(PLAIN_ALGORITHM, new dbus.Variant('s', ''));
  const path = Array.isArray(opened) ? (opened[1] as unknown) : undefined;
  if (typeof path !== 'string') throw new SecretServiceFailure('keychainUnavailable');
  return { path, cipher: plainCipher };
}

async function lookupOnBus(bus: DbusBus, dbus: DbusModule, attributes: Readonly<Record<string, string>>): Promise<Lookup> {
  const service = (await bus.getProxyObject(SECRETS_NAME, SECRETS_PATH)).getInterface(SERVICE_INTERFACE);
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

  const secret = await inSession(service, dbus, async (session) => {
    const secrets = await method(service, 'GetSecrets')(items, session.path);
    if (typeof secrets !== 'object' || secrets === null) return null;
    for (const item of items) {
      const text = secretText((secrets as Record<string, unknown>)[item], session.cipher);
      if (text !== null) return text;
    }
    return null;
  });
  if (secret !== null) return { ok: true, secret };
  // Unlocking succeeded but the items still came back locked or empty.
  return { ok: false, reason: locked.length > 0 && unlocked.length === 0 ? 'locked' : 'empty' };
}

/**
 * Opens the session bus, runs `work` on it and disconnects. Rejects with `SecretServiceFailure`
 * when there is no bus, its client cannot load, or the connection fails.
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
  const created = await inSession(service, dbus, (session) => {
    const sealed = session.cipher.encrypt(Buffer.from(secret, 'utf8'));
    // Secret struct (oayays): session, parameters, value, content type.
    return method(collection, 'CreateItem')(properties, [session.path, sealed.parameters, sealed.value, 'text/plain'], true);
  });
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
