/**
 * The directory's phone notification-preferences relay as pure functions (PRD PAN-5022 D-6 to D-10).
 *
 * A phone stores one prefs box per paired machine with `prefs-store`; the directory holds it as a
 * `held_prefs` row (replaced on every store) and hands it to the machine as `prefs-event`, at once
 * when the machine is online and on its next `hello` otherwise. The machine answers `prefs-ack`;
 * a matching ack deletes the row and tells the phone with `prefs-applied`.
 *
 * It imports only types from directory-state.ts, like push-state.ts, so the runtime import graph
 * stays acyclic: directory-state.ts and client-state.ts import values from here, never the reverse.
 * Log effects never carry the box (D-14): the directory cannot read it and never logs it.
 */
import { PREFS_STORE_RATE_PER_MINUTE } from '../../../packages/contracts/src/connect.ts';
import type {
  ClientToDirectoryFrame,
  MachineToDirectoryFrame,
  PrefsHeld,
  PrefsStoreError,
} from '../../../packages/contracts/src/connect.ts';
import type { DirectoryEffect, DirectoryState, HeldPrefsRow, ReduceContext, ReduceResult } from './directory-state.ts';
import type { PushWindow } from './push-state.ts';

type PrefsStoreFrame = Extract<ClientToDirectoryFrame, { type: 'prefs-store' }>;
type PrefsAckFrame = Extract<MachineToDirectoryFrame, { type: 'prefs-ack' }>;

function prefsLog(type: string, environmentId: string | null, clientId: string, outcome: string): DirectoryEffect {
  return { kind: 'log', type, environmentId, outcome, clientId };
}

function refuse(state: DirectoryState, clientId: string, f: PrefsStoreFrame, error: PrefsStoreError): ReduceResult {
  return {
    state,
    effects: [
      { kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: f.requestId, ok: false, error } },
      prefsLog(f.type, f.to, clientId, error),
    ],
  };
}

/**
 * A phone's `prefs-store` (D-6, D-7, D-10): the sender must be a phone, `to` a machine of the
 * account, and the account under `PREFS_STORE_RATE_PER_MINUTE` this UTC minute. Only an accepted
 * store counts toward the limit. It replaces the row for (phone, machine).
 */
export function prefsStoreAnswer(state: DirectoryState, clientId: string, f: PrefsStoreFrame, ctx: ReduceContext): ReduceResult {
  const client = state.clients.find((c) => c.clientId === clientId);
  if (!client || client.platform === 'node') return refuse(state, clientId, f, 'not_a_phone');
  if (!state.machines.some((m) => m.environmentId === f.to)) return refuse(state, clientId, f, 'unknown_machine');
  const minute = Math.floor(ctx.now / 60_000);
  const count = state.prefsWindow?.minute === minute ? state.prefsWindow.count : 0;
  if (count >= PREFS_STORE_RATE_PER_MINUTE) return refuse(state, clientId, f, 'rate_limited');
  const window: PushWindow = { minute, count: count + 1 };
  const row: HeldPrefsRow = { clientId, environmentId: f.to, id: f.requestId, revision: f.revision, box: f.box, storedAt: ctx.now };
  const heldPrefs = [...state.heldPrefs.filter((r) => !(r.clientId === clientId && r.environmentId === f.to)), row];
  const online = ctx.online.has(f.to);
  const effects: DirectoryEffect[] = [
    { kind: 'put-held-prefs', row },
    { kind: 'put-prefs-window', window },
    { kind: 'send', to: 'self', frame: { type: 'prefs-stored', requestId: f.requestId, ok: true } },
  ];
  if (online) effects.push({ kind: 'send', to: { environmentId: f.to }, frame: prefsEvent(row) });
  effects.push(prefsLog(f.type, f.to, clientId, online ? 'delivered' : 'held'));
  return { state: { ...state, heldPrefs, prefsWindow: window }, effects };
}

/**
 * A machine's `prefs-ack` (D-6, D-8): a row of this machine whose id matches is deleted and its
 * phone hears `prefs-applied`. An ack for a row a newer store replaced changes nothing.
 */
export function prefsAckAnswer(state: DirectoryState, environmentId: string, f: PrefsAckFrame): ReduceResult {
  const row = state.heldPrefs.find((r) => r.clientId === f.clientId && r.environmentId === environmentId);
  if (!row || row.id !== f.id) return { state, effects: [prefsLog(f.type, environmentId, f.clientId, 'stale_ack')] };
  return {
    state: { ...state, heldPrefs: state.heldPrefs.filter((r) => r !== row) },
    effects: [
      { kind: 'delete-held-prefs', clientId: f.clientId, environmentId },
      { kind: 'send', to: { clientId: f.clientId }, frame: { type: 'prefs-applied', from: environmentId, revision: row.revision } },
      prefsLog(f.type, environmentId, f.clientId, 'applied'),
    ],
  };
}

function prefsEvent(row: HeldPrefsRow): Extract<DirectoryEffect, { kind: 'send' }>['frame'] {
  return { type: 'prefs-event', id: row.id, clientId: row.clientId, box: row.box };
}

/** One `prefs-event` send to 'self' per row held for `environmentId`, oldest first (D-7). */
export function heldPrefsSends(state: DirectoryState, environmentId: string): DirectoryEffect[] {
  return state.heldPrefs
    .filter((r) => r.environmentId === environmentId)
    .sort((a, b) => a.storedAt - b.storedAt)
    .map((r): DirectoryEffect => ({ kind: 'send', to: 'self', frame: prefsEvent(r) }));
}

/** `{ environmentId, revision }` of every row held for `clientId` (D-8). */
export function prefsHeldOf(state: DirectoryState, clientId: string): PrefsHeld[] {
  return state.heldPrefs.filter((r) => r.clientId === clientId).map((r) => ({ environmentId: r.environmentId, revision: r.revision }));
}

/** The held rows without `clientId`'s (its storage goes with the `delete-client` SQL). */
export function withoutClientPrefs(state: DirectoryState, clientId: string): readonly HeldPrefsRow[] {
  return state.heldPrefs.filter((r) => r.clientId !== clientId);
}

/** The held rows without `environmentId`'s (its storage goes with the `delete-machine` SQL). */
export function withoutMachinePrefs(state: DirectoryState, environmentId: string): readonly HeldPrefsRow[] {
  return state.heldPrefs.filter((r) => r.environmentId !== environmentId);
}
