/** PAN-5022 WI-5: the directory's held-prefs reducer (prefs-state.ts) and its storage rows. */
import { describe, expect, it } from 'vitest';
import { PREFS_STORE_RATE_PER_MINUTE, RELAY_MONTHLY_CAP_BYTES } from '../../../../packages/contracts/src/connect.ts';
import type { ClientToDirectoryFrame, MachineToDirectoryFrame } from '../../../../packages/contracts/src/connect.ts';
import { ACCOUNT_TABLES } from '../../../../services/connect/src/account-view.ts';
import { EMPTY_DIRECTORY } from '../../../../services/connect/src/directory-state.ts';
import type { ClientRow, DirectoryEffect, DirectoryState, MachineRow, ReduceContext } from '../../../../services/connect/src/directory-state.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import {
  heldPrefsSends,
  prefsAckAnswer,
  prefsHeldOf,
  prefsStoreAnswer,
  withoutClientPrefs,
  withoutMachinePrefs,
} from '../../../../services/connect/src/prefs-state.ts';

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const env = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const cid = (n: number) => `00000000-0000-4000-9000-${n.toString(16).padStart(12, '0')}`;
const BOX_MARKER = 'UFJFRlMtQk9YLU1BUktFUg==';
const rid = (n: number) => n.toString(16).padStart(32, '0');

function ctx(over: Partial<ReduceContext> = {}): ReduceContext {
  return { now: NOW, online: new Set(), stunUrls: [], relayCapBytes: RELAY_MONTHLY_CAP_BYTES, turnConfigured: false, ...over };
}

function machine(n: number): MachineRow {
  return {
    environmentId: env(n),
    label: `machine-${n}`,
    publicKeyHex: 'ab'.repeat(32),
    fingerprint: `fp-${n}`,
    endpoints: [],
    serverVersion: '0.96.0',
    deviceId: `d-${n}`,
    registeredAt: NOW,
    lastSeenAt: NOW,
  };
}

function client(n: number, platform: ClientRow['platform'] = 'ios'): ClientRow {
  return {
    clientId: cid(n),
    label: `phone-${n}`,
    publicKeyHex: 'cd'.repeat(32),
    platform,
    appVersion: '1.0.0',
    deviceId: `p-${n}`,
    registeredAt: NOW,
    lastSeenAt: NOW,
    push: null,
    activity: null,
  };
}

const BASE: DirectoryState = { ...EMPTY_DIRECTORY, machines: [machine(1), machine(2)], clients: [client(1), client(2), client(3, 'node')] };

function store(n: number, to: string, revision: number): Extract<ClientToDirectoryFrame, { type: 'prefs-store' }> {
  return { type: 'prefs-store', requestId: rid(n), to, revision, box: BOX_MARKER };
}

function ack(id: string, clientId: string): Extract<MachineToDirectoryFrame, { type: 'prefs-ack' }> {
  return { type: 'prefs-ack', id, clientId };
}

const sends = (effects: DirectoryEffect[]) => effects.filter((e) => e.kind === 'send');
const logs = (effects: DirectoryEffect[]) => effects.filter((e) => e.kind === 'log');

describe('prefsStoreAnswer (PAN-5022 D-6, D-7, D-10)', () => {
  it('holds the row for an offline machine and answers ok with no prefs-event', () => {
    const { state, effects } = prefsStoreAnswer(BASE, cid(1), store(1, env(1), 3), ctx());
    expect(state.heldPrefs).toEqual([{ clientId: cid(1), environmentId: env(1), id: rid(1), revision: 3, box: BOX_MARKER, storedAt: NOW }]);
    expect(state.prefsWindow).toEqual({ minute: Math.floor(NOW / 60_000), count: 1 });
    expect(effects).toContainEqual({ kind: 'put-held-prefs', row: state.heldPrefs[0] });
    expect(effects).toContainEqual({ kind: 'put-prefs-window', window: state.prefsWindow });
    expect(sends(effects)).toEqual([{ kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: rid(1), ok: true } }]);
    expect(logs(effects)).toEqual([{ kind: 'log', type: 'prefs-store', environmentId: env(1), outcome: 'held', clientId: cid(1) }]);
  });

  it('also sends prefs-event to an online machine', () => {
    const { effects } = prefsStoreAnswer(BASE, cid(1), store(1, env(1), 3), ctx({ online: new Set([env(1)]) }));
    expect(sends(effects)).toEqual([
      { kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: rid(1), ok: true } },
      { kind: 'send', to: { environmentId: env(1) }, frame: { type: 'prefs-event', id: rid(1), clientId: cid(1), box: BOX_MARKER } },
    ]);
    expect(logs(effects)[0]).toMatchObject({ outcome: 'delivered' });
  });

  it('replaces the row on a second store for the same phone and machine', () => {
    const first = prefsStoreAnswer(BASE, cid(1), store(1, env(1), 3), ctx()).state;
    const other = prefsStoreAnswer(first, cid(1), store(2, env(2), 3), ctx()).state;
    const { state } = prefsStoreAnswer(other, cid(1), store(3, env(1), 4), ctx({ now: NOW + 1_000 }));
    const forEnv1 = state.heldPrefs.filter((r) => r.environmentId === env(1));
    expect(forEnv1).toEqual([{ clientId: cid(1), environmentId: env(1), id: rid(3), revision: 4, box: BOX_MARKER, storedAt: NOW + 1_000 }]);
    expect(state.heldPrefs).toHaveLength(2);
  });

  it.each([
    ['a connector', cid(3), env(1), 'not_a_phone'],
    ['an unregistered client', cid(9), env(1), 'not_a_phone'],
    ['a machine the account does not have', cid(1), env(9), 'unknown_machine'],
  ] as const)('refuses %s with %s', (_name, from, to, error) => {
    const { state, effects } = prefsStoreAnswer(BASE, from, store(1, to, 3), ctx());
    expect(state).toBe(BASE);
    expect(sends(effects)).toEqual([{ kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: rid(1), ok: false, error } }]);
    expect(logs(effects)).toEqual([{ kind: 'log', type: 'prefs-store', environmentId: to, outcome: error, clientId: from }]);
  });

  it('refuses the 61st store in one UTC minute and accepts one the next minute', () => {
    let state = BASE;
    for (let n = 1; n <= PREFS_STORE_RATE_PER_MINUTE; n++) {
      const result = prefsStoreAnswer(state, cid(1), store(n, env(1), n), ctx());
      expect(sends(result.effects)[0]).toMatchObject({ frame: { ok: true } });
      state = result.state;
    }
    const limited = prefsStoreAnswer(state, cid(2), store(100, env(1), 1), ctx());
    expect(limited.state).toBe(state);
    expect(sends(limited.effects)).toEqual([
      { kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: rid(100), ok: false, error: 'rate_limited' } },
    ]);
    const next = prefsStoreAnswer(state, cid(2), store(101, env(1), 1), ctx({ now: NOW + 60_000 }));
    expect(sends(next.effects)[0]).toMatchObject({ frame: { type: 'prefs-stored', ok: true } });
    expect(next.state.prefsWindow).toEqual({ minute: Math.floor(NOW / 60_000) + 1, count: 1 });
  });
});

describe('prefsAckAnswer (PAN-5022 D-6, D-8)', () => {
  const held = prefsStoreAnswer(BASE, cid(1), store(1, env(1), 3), ctx()).state;

  it('deletes the matching row and sends prefs-applied with its revision to the phone', () => {
    const { state, effects } = prefsAckAnswer(held, env(1), ack(rid(1), cid(1)));
    expect(state.heldPrefs).toEqual([]);
    expect(effects).toEqual([
      { kind: 'delete-held-prefs', clientId: cid(1), environmentId: env(1) },
      { kind: 'send', to: { clientId: cid(1) }, frame: { type: 'prefs-applied', from: env(1), revision: 3 } },
      { kind: 'log', type: 'prefs-ack', environmentId: env(1), outcome: 'applied', clientId: cid(1) },
    ]);
  });

  it('keeps a row a newer store replaced and logs stale_ack', () => {
    const replaced = prefsStoreAnswer(held, cid(1), store(2, env(1), 4), ctx()).state;
    const { state, effects } = prefsAckAnswer(replaced, env(1), ack(rid(1), cid(1)));
    expect(state).toBe(replaced);
    expect(state.heldPrefs).toMatchObject([{ id: rid(2), revision: 4 }]);
    expect(effects).toEqual([{ kind: 'log', type: 'prefs-ack', environmentId: env(1), outcome: 'stale_ack', clientId: cid(1) }]);
  });

  it('never deletes another machine\'s row', () => {
    const { state, effects } = prefsAckAnswer(held, env(2), ack(rid(1), cid(1)));
    expect(state).toBe(held);
    expect(logs(effects)[0]).toMatchObject({ outcome: 'stale_ack' });
  });
});

describe('held prefs helpers (PAN-5022 D-7, D-8)', () => {
  let state = BASE;
  state = prefsStoreAnswer(state, cid(1), store(1, env(1), 3), ctx()).state;
  state = prefsStoreAnswer(state, cid(2), store(2, env(1), 5), ctx({ now: NOW + 10 })).state;
  state = prefsStoreAnswer(state, cid(1), store(3, env(2), 3), ctx({ now: NOW + 20 })).state;

  it('sends one prefs-event per row held for a machine, oldest first', () => {
    expect(heldPrefsSends(state, env(1))).toEqual([
      { kind: 'send', to: 'self', frame: { type: 'prefs-event', id: rid(1), clientId: cid(1), box: BOX_MARKER } },
      { kind: 'send', to: 'self', frame: { type: 'prefs-event', id: rid(2), clientId: cid(2), box: BOX_MARKER } },
    ]);
    expect(heldPrefsSends(state, env(9))).toEqual([]);
  });

  it('lists a phone\'s own held rows', () => {
    expect(prefsHeldOf(state, cid(1))).toEqual([
      { environmentId: env(1), revision: 3 },
      { environmentId: env(2), revision: 3 },
    ]);
    expect(prefsHeldOf(state, cid(3))).toEqual([]);
  });

  it('drops a phone\'s or a machine\'s rows', () => {
    expect(withoutClientPrefs(state, cid(1)).map((r) => r.id)).toEqual([rid(2)]);
    expect(withoutMachinePrefs(state, env(1)).map((r) => r.id)).toEqual([rid(3)]);
  });
});

describe('the box stays out of logs and storage lists (PAN-5022 D-14)', () => {
  it('no log effect carries the box', () => {
    const all: DirectoryEffect[] = [];
    let state = BASE;
    for (const [from, to, n] of [[cid(1), env(1), 1], [cid(3), env(1), 2], [cid(1), env(9), 3], [cid(2), env(2), 4]] as const) {
      const result = prefsStoreAnswer(state, from, store(n, to, 1), ctx({ online: new Set([env(2)]) }));
      all.push(...result.effects);
      state = result.state;
    }
    all.push(...prefsAckAnswer(state, env(1), ack(rid(1), cid(1))).effects, ...prefsAckAnswer(state, env(1), ack(rid(9), cid(1))).effects);
    expect(logs(all).length).toBeGreaterThan(0);
    for (const effect of logs(all)) expect(JSON.stringify(effect)).not.toContain(BOX_MARKER);
  });

  it('creates held_prefs and lists it for account deletion', () => {
    expect(SCHEMA.some((statement) => statement.includes('CREATE TABLE IF NOT EXISTS held_prefs'))).toBe(true);
    expect(ACCOUNT_TABLES).toContain('held_prefs');
  });
});
