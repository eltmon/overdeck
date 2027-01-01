/** PAN-7794: a Google Chat connection that ends leaves no route, event id, record or shared file (PAN-8329) behind. */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationRequestFrame } from '../../../../packages/contracts/src/connect.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import {
  forgetIntegrationMachine, handleIntegrationInternal, handleIntegrationRequest, IntegrationAccountStore, type IntegrationRequestContext,
} from '../../../../services/connect/src/integrations/account-store.ts';
import { SHARED_FILE_KEPT_MS } from '../../../../services/connect/src/integrations/google-chat-shared-file.ts';
import { handle } from '../../../../services/connect/src/routes.ts';
import {
  ACCOUNT_A, ACCOUNT_B, ADA, BO, clickEvent, ENV_1, googleChatWorld, type GoogleChatWorld, jsonAnswer, messageEvent, NOW, type ObjectCall, SPACE, sqlShim,
} from './google-chat-harness.ts';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;
const publicKey = Buffer.alloc(32);
sodium.crypto_box_seed_keypair(publicKey, Buffer.alloc(32), Buffer.alloc(32, 1));
const ENV_2 = '00000000-0000-4000-8000-000000000002';

const CONNECTION = `google-chat:${ADA}`;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

/** Keeps every call that awaits `wait` until `release`. */
function hold() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait: () => released };
}
/** Lets everything that waits for no held call finish. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

const delivered = (call: ObjectCall) => jsonAnswer(call.path === '/integration-event' ? { delivered: true, label: 'Studio' } : { ok: true });
/** An account object that answers each `/integration-event` only after `gate` is released. */
const heldForward = (gate: ReturnType<typeof hold>) => async (call: ObjectCall) => {
  if (call.path === '/integration-event') await gate.wait();
  return delivered(call);
};

const send = (t: GoogleChatWorld, event: Record<string, unknown>) => t.post(CONNECTION, INSTALL_PATHS.event, { body: googleChatForwardBody(event) });
const uninstall = (t: GoogleChatWorld, caller = ACCOUNT_A) => t.post(CONNECTION, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, caller);

/** Ada is connected and has allowed Bo. */
async function connected(options: Parameters<typeof googleChatWorld>[0] = {}): Promise<GoogleChatWorld> {
  const t = googleChatWorld(options);
  await t.connect(ADA, 'Ada Lovelace', [BO]);
  t.accountCalls.length = 0;
  return t;
}

/** What a connection wrote about its messages: the ids it handled, the routes it noted and the routes that still name it. */
async function traces(t: GoogleChatWorld) {
  return {
    seen: t.rows(CONNECTION, 'seen_deliveries'),
    noted: t.rows(CONNECTION, 'chat_routes'),
    routes: [await t.route(`space-${SPACE}`), await t.route(`user-${BO}`)],
  };
}
const NO_TRACES = { seen: [], noted: [], routes: [null, null] };

describe('the end of a Google Chat connection (PAN-7794 WI-1)', () => {
  it('a mention or click on its way when the person disconnects leaves no id and no route', async () => {
    const gate = hold();
    const t = await connected({ account: heldForward(gate) });
    const events = [send(t, messageEvent(ADA)), send(t, messageEvent(BO)), send(t, clickEvent(BO, ADA))];
    await settle();
    expect(t.accountCalls).toHaveLength(3);
    let ended = false;
    const removal = uninstall(t).then((res) => { ended = true; return res; });
    await settle();
    expect(ended).toBe(false);
    expect((await send(t, messageEvent(ADA))).body).toEqual({ outcome: 'not_installed' });
    gate.release();
    expect((await Promise.all(events)).map((res) => res.body['outcome'])).toEqual(['forwarded', 'forwarded', 'forwarded']);
    expect((await removal).body).toMatchObject({ ok: true, removed: true });
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toEqual([]);
  });

  it('a disconnect waits for a route that is being written, and clears it', async () => {
    const gate = hold();
    const t = await connected();
    t.intercept.object = async (call) => {
      if (call.path === '/route-set') await gate.wait();
      return null;
    };
    const event = send(t, messageEvent(ADA));
    await settle();
    let ended = false;
    const removal = uninstall(t).then((res) => { ended = true; return res; });
    await settle();
    expect(ended).toBe(false);
    gate.release();
    expect((await event).body['outcome']).toBe('forwarded');
    await removal;
    expect(await traces(t)).toEqual(NO_TRACES);
  });

  it('an event of a connection that was made again records nothing and writes no route', async () => {
    const gate = hold();
    const t = await connected({ account: heldForward(gate) });
    const event = send(t, messageEvent(ADA));
    await settle();
    t.clock.now += 1;
    await t.connect(ADA, 'Ada Lovelace');
    gate.release();
    expect((await event).body['outcome']).toBe('forwarded');
    expect(await traces(t)).toEqual(NO_TRACES);
  });

  /** Ada's connection with a handled message in a space of her own and one of Bo, so both kinds of route exist. */
  async function used(options: Parameters<typeof googleChatWorld>[0] = {}): Promise<GoogleChatWorld> {
    const t = await connected(options);
    await send(t, messageEvent(ADA));
    await send(t, messageEvent(BO));
    expect((await traces(t)).routes).toEqual([ADA, ADA]);
    t.clock.now += 1;
    return t;
  }

  it('a takeover clears the routes and the handled ids of the first account', async () => {
    const t = await used();
    await t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B);
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ account_do_id: ACCOUNT_B }]);
  });

  it('a takeover clears them also when the new account cannot be told', async () => {
    const gate = hold();
    const t = await used({
      account: async (call) => {
        if (call.name !== ACCOUNT_B || call.path !== '/integration-installed') return delivered(call);
        await gate.wait();
        return jsonAnswer({}, 500);
      },
    });
    const takeover = expect(t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B)).rejects.toThrow('install answered 500');
    await settle();
    // The new connection is already active, so a mention can claim the space for it.
    expect((await send(t, messageEvent(ADA))).body['outcome']).toBe('forwarded');
    gate.release();
    await takeover;
    expect(await traces(t)).toEqual(NO_TRACES);
    expect(t.rows(CONNECTION, 'install')).toEqual([]);
  });

  it('a takeover that cannot tell the first account changes nothing', async () => {
    const t = await used({ account: (call) => (call.path === '/integration-removed' ? jsonAnswer({}, 500) : delivered(call)) });
    const before = await traces(t);
    await expect(t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B)).rejects.toThrow('install answered 500');
    expect(await traces(t)).toEqual(before);
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ account_do_id: ACCOUNT_A }]);
    expect(t.rows(CONNECTION, 'allowlist')).toMatchObject([{ user_id: BO }]);
    expect((await send(t, messageEvent(BO))).body['outcome']).toBe('forwarded');
  });
});

describe('Disconnect and a takeover delete the files (PAN-8329)', () => {
  const FILES = 'https://files.test';
  const files = { FILES_BASE_URL: FILES, INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}` };
  /** Every link that a file was opened for, which no answer of the Worker says before the post. */
  async function sharing() {
    const t = await connected({ env: files });
    await send(t, messageEvent(ADA));
    const links: string[] = [];
    const objects = t.env.INSTALLS;
    const get = objects.get.bind(objects);
    objects.get = ((id: DurableObjectId) => ({
      fetch: (url: string, init: RequestInit) => {
        const key = new Headers(init.headers).get('x-shared-file-key');
        if (url.endsWith('/open')) links.push(`${FILES}/f/${id.toString()}/${key}`);
        return get(id).fetch(url, init);
      },
    })) as unknown as typeof objects.get;
    const upload = () => t.post(CONNECTION, INSTALL_PATHS.chat, {
      environmentId: ENV_1, call: { op: 'upload', space: SPACE, name: 'plan.zip', size: 5, offset: 0, ticket: null, data: Buffer.from('bytes').toString('base64') },
    }, ACCOUNT_A);
    const statuses = async () => {
      const found = new Set<number>();
      for (const link of links) found.add((await handle(new Request(link), t.env, t.deps)).status);
      return [...found];
    };
    return { t, links, upload, statuses };
  }

  it.each<[string, (t: GoogleChatWorld) => Promise<unknown>]>([
    ['a disconnect', (t) => uninstall(t)],
    ['a takeover', (t) => t.connect(ADA, 'Ada Lovelace', [], ACCOUNT_B)],
  ])('%s ends every link, also of more files than one batch', async (_what, end) => {
    const { t, links, upload, statuses } = await sharing();
    for (let i = 0; i < 52; i++) expect((await upload()).body['ok']).toBe(true);
    expect([links.length, await statuses()]).toEqual([52, [200]]);
    await end(t);
    expect(await statuses()).toEqual([404]);
    expect(t.rows(CONNECTION, 'chat_links')).toEqual([]);
    for (const id of t.files()) expect(t.rows(id, 'shared_file_pieces')).toEqual([]);
  });

  it('a connect of the same account keeps them', async () => {
    const { t, upload, statuses } = await sharing();
    await upload();
    await t.connect(ADA, 'Ada Lovelace');
    expect(await statuses()).toEqual([200]);
  });

  it('waits for an upload that runs, and refuses one that starts then', async () => {
    const { t, links, upload, statuses } = await sharing();
    const gate = hold();
    t.intercept.object = async (call) => {
      if (call.path === '/open') await gate.wait();
      return null;
    };
    const running = upload();
    await settle();
    const removal = uninstall(t);
    await settle();
    expect((await upload()).body).toMatchObject({ ok: false, error: 'refused' });
    gate.release();
    expect((await running).body['ok']).toBe(true);
    expect((await removal).body).toMatchObject({ removed: true });
    expect([links.length, await statuses()]).toEqual([1, [404]]);
    expect(t.rows(CONNECTION, 'chat_links')).toEqual([]);
  });

  it('goes on when an object does not answer, and says so in the log', async () => {
    const { t, upload, statuses } = await sharing();
    await upload();
    t.intercept.object = (call) => (call.path === '/delete' ? jsonAnswer({}, 500) : null);
    expect((await uninstall(t)).body).toMatchObject({ removed: true });
    expect(vi.mocked(console.log).mock.calls.flat().filter((line) => String(line).includes('shared-file'))).toEqual([
      JSON.stringify({ frame: 'google-chat-shared-file', env: ENV_1, outcome: 'clear_failed' }),
    ]);
    // Its own alarm ends it.
    expect(await statuses()).toEqual([200]);
    t.clock.now = NOW + SHARED_FILE_KEPT_MS;
    await t.runAlarms();
    expect(await statuses()).toEqual([404]);
  });
});

/**
 * Ada is connected through a real account store, the account object of ACCOUNT_A. Its machines are
 * offline, so a forwarded message is held.
 */
async function listed() {
  const db = new DatabaseSync(':memory:');
  const store = new IntegrationAccountStore(sqlShim(db), { now: () => world.clock.now, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) });
  /** Runs before the account object handles a call; a response answers instead of it. */
  const intercept: { account: ((call: ObjectCall) => Promise<Response | null>) | null } = { account: null };
  const world = googleChatWorld({
    account: async (call, init) => (await intercept.account?.(call))
      ?? handleIntegrationInternal(call.path, new Request(`https://directory${call.path}`, init), host),
  });
  const sent: unknown[] = [];
  const host: IntegrationRequestContext = {
    env: world.env, store, accountDoId: ACCOUNT_A, environmentId: ENV_1, publicKeyHex: null,
    broadcastChanged: () => {}, machine: () => ({ label: 'Studio', publicKeyHex: publicKey.toString('hex') }),
    sendToMachine: () => false, rearm: async () => {}, send: (frame) => { sent.push(frame); },
  };
  await world.connect(ADA, 'Ada Lovelace');
  const select = (table: string, column: string) => db.prepare(`SELECT ${column} FROM ${table} ORDER BY ${column}`).all().map((r) => r[column]);
  const request = async (frame: Omit<IntegrationRequestFrame, 'requestId'>) => {
    await handleIntegrationRequest({ ...frame, requestId: 'r' } as IntegrationRequestFrame, host);
    expect(sent.at(-1)).toMatchObject({ type: 'integration-installs' });
  };
  return {
    ...world,
    host,
    accountIntercept: intercept,
    disconnect: () => request({ type: 'integration-uninstall', provider: 'google-chat', workspaceId: ADA } as Omit<IntegrationRequestFrame, 'requestId'>),
    list: () => request({ type: 'integration-list' } as Omit<IntegrationRequestFrame, 'requestId'>),
    held: () => select('integration_events', 'received_at'),
    /** When the record and the account entry were made: both the same, or neither. */
    both: () => ({ record: world.rows(CONNECTION, 'install').map((r) => r['installed_at']), entry: select('integration_installs', 'installed_at') }),
    /** Connects Ada again, later than before. */
    async reconnect(environmentId = ENV_1): Promise<void> {
      world.clock.now += 1;
      const body = { accountDoId: ACCOUNT_A, environmentId, workspaceId: ADA, workspaceName: 'Ada Lovelace', installer: { id: ADA, name: 'Ada Lovelace' } };
      expect((await world.post(CONNECTION, INSTALL_PATHS.install, body)).status).toBe(200);
    },
  };
}

/** Runs `meanwhile` after the object has answered `path` once, and before that answer arrives. */
function beforeAnswer(t: Awaited<ReturnType<typeof listed>>, path: string, meanwhile: () => Promise<unknown>): void {
  t.intercept.object = async (call) => {
    if (call.path !== path) return null;
    t.intercept.object = null;
    const res = await t.post(call.name, path, call.body, ACCOUNT_A);
    await meanwhile();
    return jsonAnswer(res.body, res.status);
  };
}

describe('the account entry of a Google Chat connection (PAN-7794 WI-2)', () => {
  const NEITHER = { record: [], entry: [] };

  it('a connect during the disconnect keeps the record and its entry, while the routes are cleared', async () => {
    const t = await listed();
    await send(t, messageEvent(ADA));
    let reconnect: Promise<void> | undefined;
    t.intercept.object = async (call) => {
      if (call.path === '/route-clear') reconnect = t.reconnect();
      return null;
    };
    await t.disconnect();
    await reconnect;
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  });

  it('a connect during the disconnect keeps the record and its entry, before the answer arrives', async () => {
    const t = await listed();
    beforeAnswer(t, INSTALL_PATHS.uninstall, () => t.reconnect());
    await t.disconnect();
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  });

  it('a disconnect that waited for a connect removes both', async () => {
    const t = await listed();
    const gate = hold();
    t.accountIntercept.account = async (call) => {
      if (call.path === '/integration-installed') await gate.wait();
      return null;
    };
    const reconnect = t.reconnect();
    await settle();
    const disconnect = t.disconnect();
    await settle();
    gate.release();
    await Promise.all([reconnect, disconnect]);
    expect(t.both()).toEqual(NEITHER);
  });

  it('a connect that fails during the disconnect leaves neither', async () => {
    const t = await listed();
    await send(t, messageEvent(ADA));
    t.accountIntercept.account = async (call) => (call.path === '/integration-installed' ? jsonAnswer({}, 500) : null);
    let failed: Promise<void> | undefined;
    t.intercept.object = async (call) => {
      if (call.path === '/route-clear' && failed === undefined) failed = expect(t.reconnect()).rejects.toThrow();
      return null;
    };
    await t.disconnect();
    await failed;
    expect(t.both()).toEqual(NEITHER);
  });

  it('a list that meets a new connect keeps its entry', async () => {
    const t = await listed();
    // The object forgot the connection and the account did not hear of it.
    await uninstall(t);
    beforeAnswer(t, INSTALL_PATHS.status, () => t.reconnect());
    await t.list();
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  });

  it('removing the old machine keeps a connection that moved', async () => {
    const t = await listed();
    t.intercept.object = async (call) => {
      if (call.path === INSTALL_PATHS.uninstall) await t.reconnect(ENV_2);
      return null;
    };
    await forgetIntegrationMachine(t.host, ENV_1);
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
    expect(t.rows(CONNECTION, 'install')).toMatchObject([{ environment_id: ENV_2 }]);
  });

  it('a disconnect deletes a message that was on its way, and keeps one of the new connection', async () => {
    const t = await listed();
    const gate = hold();
    t.accountIntercept.account = async (call) => {
      if (call.path === '/integration-event') await gate.wait();
      return null;
    };
    beforeAnswer(t, INSTALL_PATHS.uninstall, async () => {
      await t.reconnect();
      await send(t, messageEvent(ADA));
    });
    const onItsWay = send(t, messageEvent(ADA));
    await settle();
    const disconnect = t.disconnect();
    await settle();
    gate.release();
    expect((await onItsWay).body['outcome']).toBe('held');
    await disconnect;
    expect(t.held()).toEqual([NOW + 1]);
    expect(t.both()).toEqual({ record: [NOW + 1], entry: [NOW + 1] });
  });
});
