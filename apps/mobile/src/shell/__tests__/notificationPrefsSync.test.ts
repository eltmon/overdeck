import { generateStaticKeyPair, openBox, type DirectoryWebState } from '@overdeck/anywhere-channel/web';
import type { ClientToDirectoryFrame, DirectoryToClientFrame, PrefsHeld } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const channelRequests = vi.hoisted(() => [] as Array<{ path: string; body: Uint8Array | undefined }>);
vi.mock('@overdeck/anywhere-channel/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@overdeck/anywhere-channel/web')>()),
  requestOnChannel: vi.fn(async (_stream: unknown, request: { path: string; body?: Uint8Array }) => {
    channelRequests.push({ path: request.path, body: request.body });
    return { response: { status: 200 } };
  }),
}));

import {
  createPrefsSync,
  PREFS_SYNC_RETRY_BACKOFF_MS,
  PREFS_SYNC_SEND_TIMEOUT_MS,
  putPrefsOver,
  type PrefsSyncDeps,
} from '../notificationPrefsSync';
import { markSynced, relayedRevision, syncedRevision, writeNotificationPrefs } from '../notificationPrefs';
import type { PairedMachine } from '../types';

const CLIENT_ID = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9';

function machine(id: string, label: string): PairedMachine {
  return {
    environmentId: id,
    label,
    machineKeyHex: 'ab'.repeat(32),
    linkPublicKeyHex: 'cd'.repeat(32),
    linkSecretKeyHex: 'ef'.repeat(32),
    token: `opt_${label}`,
    tokenId: `tok-${label}`,
    pairedAt: '2026-11-03T00:00:00.000Z',
  };
}

const DESK = machine('e-desk', 'desk');

interface DirectoryMachineLike {
  environmentId: string;
  online: boolean;
}

function fakeDirectory(initialMachines: DirectoryMachineLike[], initialHeld: readonly PrefsHeld[] | null = null) {
  const listeners = new Set<(state: DirectoryWebState) => void>();
  const handlers = new Map<string, Set<(frame: DirectoryToClientFrame) => void>>();
  let machines = initialMachines;
  let state: DirectoryWebState = 'online';
  let prefsHeld = initialHeld;
  const sent: ClientToDirectoryFrame[] = [];
  let accept = true;
  return {
    sent,
    directory: {
      get state() {
        return state;
      },
      get machines() {
        return machines;
      },
      get prefsHeld() {
        return prefsHeld;
      },
      send(frame: ClientToDirectoryFrame) {
        if (!accept) return false;
        sent.push(frame);
        return true;
      },
      on(type: string, handler: (frame: DirectoryToClientFrame) => void) {
        const set = handlers.get(type) ?? new Set();
        set.add(handler);
        handlers.set(type, set);
        return () => set.delete(handler);
      },
      onStateChange(listener: (s: DirectoryWebState) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as PrefsSyncDeps['directory'],
    emit(frame: DirectoryToClientFrame) {
      for (const handler of handlers.get(frame.type) ?? []) handler(frame);
    },
    /** A new `welcome-client`: a fresh `prefsHeld` array, then online. */
    welcome(held: readonly PrefsHeld[] | null) {
      prefsHeld = held === null ? null : [...held];
      state = 'online';
      for (const listener of listeners) listener(state);
    },
    refuseSends() {
      accept = false;
    },
    setMachines(next: DirectoryMachineLike[]) {
      machines = next;
      for (const listener of listeners) listener(state);
    },
    setState(next: DirectoryWebState) {
      state = next;
      for (const listener of listeners) listener(state);
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createPrefsSync (PAN-5019 WI-8)', () => {
  it('sends one PUT to a stale online machine and marks it synced', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: ['failed'] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(DESK, 1, { v: 1, pause: null, muted: ['failed'] }, expect.any(AbortSignal));
    expect(sync.status(DESK.environmentId)).toBe('synced');

    // A second syncNow with nothing new to sync sends nothing more.
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    sync.stop();
  });

  it('stays pending while offline, then sends once an onStateChange lists the machine online', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: false }]);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(sync.status(DESK.environmentId)).toBe('pending');

    fake.setMachines([{ environmentId: DESK.environmentId, online: true }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sync.status(DESK.environmentId)).toBe('synced');
    sync.stop();
  });

  it('marks a machine outdated on 404 and sends nothing more for this revision', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(async () => 404);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sync.status(DESK.environmentId)).toBe('outdated');

    fake.setMachines([{ environmentId: DESK.environmentId, online: true }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    sync.stop();
  });

  it('backs off a failure for 60 s, then retries', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(async () => 500);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sync.status(DESK.environmentId)).toBe('failed');

    await vi.advanceTimersByTimeAsync(PREFS_SYNC_RETRY_BACKOFF_MS - 1);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    sync.stop();
  });

  it('sends nothing for a machine already at the current revision', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    markSynced(DESK.environmentId, 1);
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(sync.status(DESK.environmentId)).toBe('synced');
    sync.stop();
  });

  it('re-syncs with the latest prefs once an in-flight send settles, instead of dropping the update', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const resolvers: Array<(status: number) => void> = [];
    const send = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    writeNotificationPrefs({ v: 1, pause: null, muted: ['failed'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1); // still in flight; skipped by the prefs-change trigger

    resolvers[0]?.(200);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(DESK, 2, { v: 1, pause: null, muted: ['failed'] }, expect.any(AbortSignal));

    resolvers[1]?.(200);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.status(DESK.environmentId)).toBe('synced');
    sync.stop();
  });

  it('times out a send after 10 s and treats it as a failure', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(() => new Promise<number>(() => undefined));
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });

    sync.syncNow();
    await vi.advanceTimersByTimeAsync(PREFS_SYNC_SEND_TIMEOUT_MS);
    expect(sync.status(DESK.environmentId)).toBe('failed');
    sync.stop();
  });

  it('stop() unsubscribes from both prefs and directory changes', async () => {
    writeNotificationPrefs({ v: 1, pause: null, muted: [] });
    const fake = fakeDirectory([{ environmentId: DESK.environmentId, online: true }]);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [DESK], send });
    sync.stop();

    writeNotificationPrefs({ v: 1, pause: null, muted: ['failed'] });
    fake.setState('online');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('createPrefsSync relay through the directory (PAN-5022 WI-14)', () => {
  const machineKeys = generateStaticKeyPair();
  const linkKeys = generateStaticKeyPair();
  const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const OFFICE: PairedMachine = {
    ...machine('00000000-0000-4000-8000-0000000000aa', 'office'),
    machineKeyHex: hex(machineKeys.publicKey),
    linkPublicKeyHex: hex(linkKeys.publicKey),
    linkSecretKeyHex: hex(linkKeys.secretKey),
  };
  const PAUSED = { v: 1 as const, pause: { until: null }, muted: [] };
  type PrefsStore = Extract<ClientToDirectoryFrame, { type: 'prefs-store' }>;
  const stores = (sent: ClientToDirectoryFrame[]) => sent.filter((f): f is PrefsStore => f.type === 'prefs-store');

  function offlineSync(held: readonly PrefsHeld[] | null = []) {
    const fake = fakeDirectory([{ environmentId: OFFICE.environmentId, online: false }], held);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [OFFICE], send });
    return { fake, send, sync };
  }

  async function relayed(fake: ReturnType<typeof fakeDirectory>) {
    const [store] = stores(fake.sent);
    fake.emit({ type: 'prefs-stored', requestId: store!.requestId, ok: true });
    await vi.advanceTimersByTimeAsync(0);
    return store!;
  }

  it('sends one prefs-store to an offline machine, no PUT, and prefs-stored ok makes it relayed', async () => {
    const { fake, send, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);

    expect(stores(fake.sent)).toHaveLength(1);
    expect(stores(fake.sent)[0]).toMatchObject({ type: 'prefs-store', to: OFFICE.environmentId, revision: 1 });
    expect(stores(fake.sent)[0]!.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(send).not.toHaveBeenCalled();
    expect(sync.status(OFFICE.environmentId)).toBe('pending');

    await relayed(fake);
    expect(relayedRevision(OFFICE.environmentId)).toBe(1);
    expect(sync.status(OFFICE.environmentId)).toBe('relayed');
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(1);
    sync.stop();
  });

  it('boxes the prefs so the machine opens them with the link public key, naming the clientId, machine and revision', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    const [store] = stores(fake.sent);
    const boxed = Uint8Array.from(atob(store!.box), (c) => c.charCodeAt(0));
    const opened = openBox(boxed, linkKeys.publicKey, machineKeys.secretKey);
    expect(opened).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(opened!))).toEqual({
      v: 1,
      clientId: CLIENT_ID,
      environmentId: OFFICE.environmentId,
      revision: 1,
      prefs: PAUSED,
    });
    sync.stop();
  });

  it('becomes synced on prefs-applied', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    await relayed(fake);
    fake.emit({ type: 'prefs-applied', from: OFFICE.environmentId, revision: 1 });
    expect(syncedRevision(OFFICE.environmentId)).toBe(1);
    expect(sync.status(OFFICE.environmentId)).toBe('synced');
    sync.stop();
  });

  it('keeps relayed on a welcome that lists the machine at the relayed revision, and becomes synced on one that does not', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    await relayed(fake);

    fake.welcome([{ environmentId: OFFICE.environmentId, revision: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.status(OFFICE.environmentId)).toBe('relayed');

    fake.welcome([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.status(OFFICE.environmentId)).toBe('synced');
    sync.stop();
  });

  it('does not reconcile again on a machine-list update that brings no new welcome', async () => {
    const { fake, sync } = offlineSync([]);
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    await relayed(fake);
    fake.setMachines([{ environmentId: OFFICE.environmentId, online: false }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.status(OFFICE.environmentId)).toBe('relayed');
    sync.stop();
  });

  it('sends no prefs-store when the directory predates the relay, or at revision 0', async () => {
    const old = offlineSync(null);
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(old.fake.sent)).toEqual([]);
    old.sync.stop();

    localStorage.clear();
    const fresh = offlineSync([]);
    fresh.sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fresh.fake.sent)).toEqual([]);
    fresh.sync.stop();
  });

  it('does not retry rate_limited within 60 s, and retries after', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    fake.emit({ type: 'prefs-stored', requestId: stores(fake.sent)[0]!.requestId, ok: false, error: 'rate_limited' });
    await vi.advanceTimersByTimeAsync(PREFS_SYNC_RETRY_BACKOFF_MS - 1);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(1);
    expect(sync.status(OFFICE.environmentId)).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(2);
    sync.stop();
  });

  it('backs off after a 10 s timeout or a socket that refuses the frame', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(PREFS_SYNC_SEND_TIMEOUT_MS);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(1);
    sync.stop();

    localStorage.clear();
    const refused = offlineSync();
    refused.fake.refuseSends();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    refused.sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(relayedRevision(OFFICE.environmentId)).toBe(0);
    refused.sync.stop();
  });

  it('does not retry unknown_machine until the prefs change', async () => {
    const { fake, sync } = offlineSync();
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    fake.emit({ type: 'prefs-stored', requestId: stores(fake.sent)[0]!.requestId, ok: false, error: 'unknown_machine' });
    await vi.advanceTimersByTimeAsync(PREFS_SYNC_RETRY_BACKOFF_MS * 2);
    sync.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(1);

    writeNotificationPrefs({ ...PAUSED, muted: ['failed'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(stores(fake.sent)).toHaveLength(2);
    expect(stores(fake.sent)[1]).toMatchObject({ revision: 2 });
    sync.stop();
  });

  it('still PUTs to an online machine beside the relay', async () => {
    const fake = fakeDirectory([{ environmentId: OFFICE.environmentId, online: true }], []);
    const send = vi.fn(async () => 200);
    const sync = createPrefsSync({ directory: fake.directory, clientId: CLIENT_ID, paired: () => [OFFICE], send });
    writeNotificationPrefs(PAUSED);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledWith(OFFICE, 1, PAUSED, expect.any(AbortSignal));
    expect(stores(fake.sent)).toHaveLength(1);
    expect(sync.status(OFFICE.environmentId)).toBe('synced');
    sync.stop();
  });
});

describe('putPrefsOver (PAN-5022 D-5)', () => {
  it('sends the prefs with their revision in the PUT body', async () => {
    channelRequests.length = 0;
    const stream = { destroy: vi.fn() };
    const send = putPrefsOver({ openLink: vi.fn(async () => stream) } as never);
    const status = await send(DESK, 7, { v: 1, pause: null, muted: ['failed'] }, new AbortController().signal);
    expect(status).toBe(200);
    expect(channelRequests[0]?.path).toBe('/api/phones/self/notification-preferences');
    expect(JSON.parse(new TextDecoder().decode(channelRequests[0]?.body))).toEqual({ v: 1, pause: null, muted: ['failed'], revision: 7 });
    expect(stream.destroy).toHaveBeenCalled();
  });
});
