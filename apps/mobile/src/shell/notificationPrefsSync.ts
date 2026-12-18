/**
 * Sync the phone's notification preferences to every paired machine (PAN-5019 WI-8, D-10).
 *
 * `syncNow` sends one `PUT /api/phones/self/notification-preferences` per machine that is behind
 * the current revision, online, not already in flight, not in a 60 s failure back-off, and not
 * marked outdated for this revision. It runs on every `onNotificationPrefsChange` and on every
 * directory `onStateChange` while the directory is online (the directory also fires this on a
 * machine-list update, which is how a machine coming online gets its turn). The PUT body carries
 * the revision, so the machine's store skips prefs older than ones it already holds (PAN-5022 D-5).
 *
 * PAN-5022 relay (D-8, D-9): when the directory supports it (`prefsHeld !== null`), `syncNow` also
 * leaves a prefs box at overdeck.ai for every paired machine, online or not, whose synced and
 * relayed revisions are below the current one: `prefs-store` with `crypto_box_easy` from the
 * phone's link key for that machine to the machine key. `prefs-stored ok` marks the revision
 * relayed (status `relayed`); `prefs-applied` and a welcome whose `prefsHeld` no longer lists the
 * machine mark it synced. One relay request per machine at a time, bounded to 10 s, 60 s back-off
 * after a failure or `rate_limited`; `unknown_machine` and `not_a_phone` stop relaying to that
 * machine until the prefs change. Revision 0 (never changed) is never relayed.
 */
import { boxTo, requestOnChannel, type DirectoryWebClient } from '@overdeck/anywhere-channel/web';
import type { DirectoryToClientFrame, PhoneNotificationPreferences, PhonePrefsRelayPlaintext } from '@overdeck/contracts';

import type { Connection } from './connection';
import { markRelayed, markSynced, onNotificationPrefsChange, readNotificationPrefs, relayedRevision, syncedRevision } from './notificationPrefs';
import type { PairedMachine } from './types';

export const PREFS_SYNC_SEND_TIMEOUT_MS = 10_000;
export const PREFS_SYNC_RETRY_BACKOFF_MS = 60_000;

/** `relayed`: overdeck.ai holds the current prefs for the machine, which applies them when it connects (PAN-5022 D-12). */
export type PrefsSyncStatus = 'synced' | 'relayed' | 'pending' | 'outdated' | 'failed';

export interface PrefsSyncDeps {
  directory: Pick<DirectoryWebClient, 'state' | 'machines' | 'onStateChange' | 'prefsHeld' | 'send' | 'on'>;
  /** This install's directory client id, named inside every relayed box (PAN-5022 D-4). */
  clientId: string;
  paired(): readonly PairedMachine[];
  /** One PUT over a link channel; resolves with the HTTP status. Default `putPrefsOver(connection)`. */
  send(machine: PairedMachine, revision: number, prefs: PhoneNotificationPreferences, signal: AbortSignal): Promise<number>;
  now?: () => number;
}

type PrefsStoredFrame = Extract<DirectoryToClientFrame, { type: 'prefs-stored' }>;

export interface PrefsSync {
  syncNow(): void;
  status(environmentId: string): PrefsSyncStatus;
  onChange(listener: () => void): () => void;
  stop(): void;
}

interface MachineState {
  inFlight: boolean;
  outdatedAtRevision?: number;
  failedAt?: number;
}

interface RelayState {
  inFlight: boolean;
  failedAt?: number;
  /** `unknown_machine` or `not_a_phone` at this revision: no more relays until the prefs change. */
  unsupportedAtRevision?: number;
}

function hexBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('not hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const encoder = new TextEncoder();

/**
 * The prefs box for one machine (PAN-5022 D-3): the relay plaintext as UTF-8 JSON, boxed from the
 * phone's link secret key for that machine to its machine key, base64.
 */
export function relayBox(machine: PairedMachine, clientId: string, revision: number, prefs: PhoneNotificationPreferences): string {
  const plaintext: PhonePrefsRelayPlaintext = { v: 1, clientId, environmentId: machine.environmentId, revision, prefs };
  const bytes = encoder.encode(JSON.stringify(plaintext));
  return toBase64(boxTo(hexBytes(machine.machineKeyHex), hexBytes(machine.linkSecretKeyHex), bytes));
}

/** Run `work` with an abort signal that fires after `ms`; settles by then either way (as `signOut.ts`'s `bounded`). */
function bounded(ms: number, work: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<number>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`timed out after ${ms} ms`));
      reject(controller.signal.reason);
    }, ms);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

export function createPrefsSync(deps: PrefsSyncDeps): PrefsSync {
  const now = deps.now ?? Date.now;
  const states = new Map<string, MachineState>();
  const relays = new Map<string, RelayState>();
  const waiters = new Map<string, (frame: PrefsStoredFrame | null) => void>();
  const listeners = new Set<() => void>();
  let stopped = false;
  /**
   * The `prefsHeld` list last reconciled; a new array arrives with each `welcome-client`, so a
   * machine-list update never reconciles twice. The list present at creation may predate relays an
   * earlier sync made, so only the next welcome's list is trusted.
   */
  let reconciledHeld: readonly unknown[] | null = deps.directory.prefsHeld;

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function machineOnline(environmentId: string): boolean {
    return deps.directory.machines.some((machine) => machine.environmentId === environmentId && machine.online);
  }

  function status(environmentId: string): PrefsSyncStatus {
    const current = readNotificationPrefs().revision;
    if (syncedRevision(environmentId) >= current) return 'synced';
    if (relayedRevision(environmentId) >= current) return 'relayed';
    if (!machineOnline(environmentId)) return 'pending';
    const state = states.get(environmentId);
    if (state?.failedAt !== undefined && now() - state.failedAt < PREFS_SYNC_RETRY_BACKOFF_MS) return 'failed';
    if (state?.outdatedAtRevision === current) return 'outdated';
    return 'pending';
  }

  function shouldSend(environmentId: string, current: number): boolean {
    if (syncedRevision(environmentId) >= current) return false;
    if (!machineOnline(environmentId)) return false;
    const state = states.get(environmentId);
    if (state?.inFlight) return false;
    if (state?.failedAt !== undefined && now() - state.failedAt < PREFS_SYNC_RETRY_BACKOFF_MS) return false;
    if (state?.outdatedAtRevision === current) return false;
    return true;
  }

  async function sendTo(machine: PairedMachine, revision: number, prefs: PhoneNotificationPreferences): Promise<void> {
    states.set(machine.environmentId, { inFlight: true });
    notify();
    try {
      const httpStatus = await bounded(PREFS_SYNC_SEND_TIMEOUT_MS, (signal) => deps.send(machine, revision, prefs, signal));
      if (httpStatus === 200) {
        markSynced(machine.environmentId, revision);
        states.set(machine.environmentId, { inFlight: false });
      } else if (httpStatus === 404 || httpStatus === 405) {
        states.set(machine.environmentId, { inFlight: false, outdatedAtRevision: revision });
      } else {
        states.set(machine.environmentId, { inFlight: false, failedAt: now() });
      }
    } catch {
      states.set(machine.environmentId, { inFlight: false, failedAt: now() });
    }
    if (!stopped) {
      notify();
      // D-10: a prefs change that arrived while this machine was in flight was skipped by that
      // pass; re-run now so the latest prefs still reach it instead of waiting for another trigger.
      syncNow();
    }
  }

  function shouldRelay(environmentId: string, current: number): boolean {
    if (current < 1) return false;
    if (deps.directory.state !== 'online' || deps.directory.prefsHeld === null) return false;
    if (syncedRevision(environmentId) >= current || relayedRevision(environmentId) >= current) return false;
    const state = relays.get(environmentId);
    if (state?.inFlight) return false;
    if (state?.failedAt !== undefined && now() - state.failedAt < PREFS_SYNC_RETRY_BACKOFF_MS) return false;
    if (state?.unsupportedAtRevision === current) return false;
    return true;
  }

  /** Waits for the `prefs-stored` answering `requestId`, or null after the send bound. */
  function answerFor(requestId: string): Promise<PrefsStoredFrame | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(null), PREFS_SYNC_SEND_TIMEOUT_MS);
      function settle(frame: PrefsStoredFrame | null): void {
        clearTimeout(timer);
        waiters.delete(requestId);
        resolve(frame);
      }
      waiters.set(requestId, settle);
    });
  }

  async function relayTo(machine: PairedMachine, revision: number, prefs: PhoneNotificationPreferences): Promise<void> {
    const id = machine.environmentId;
    relays.set(id, { inFlight: true });
    let answer: PrefsStoredFrame | null = null;
    try {
      const box = relayBox(machine, deps.clientId, revision, prefs);
      const requestId = randomRequestId();
      const answered = answerFor(requestId);
      if (deps.directory.send({ type: 'prefs-store', requestId, to: id, revision, box })) answer = await answered;
      else waiters.get(requestId)?.(null);
    } catch {
      answer = null;
    }
    if (answer?.ok) {
      markRelayed(id, revision);
      relays.set(id, { inFlight: false });
    } else if (answer && (answer.error === 'unknown_machine' || answer.error === 'not_a_phone')) {
      relays.set(id, { inFlight: false, unsupportedAtRevision: revision });
    } else {
      // rate_limited, a timeout, or a socket that would not take the frame.
      relays.set(id, { inFlight: false, failedAt: now() });
    }
    if (!stopped) {
      notify();
      syncNow();
    }
  }

  /** D-8: on each welcome, a relayed revision the directory no longer holds was applied (or its machine removed). */
  function reconcile(): void {
    const held = deps.directory.prefsHeld;
    if (held === null || held === reconciledHeld) return;
    reconciledHeld = held;
    let changed = false;
    for (const machine of deps.paired()) {
      const relayed = relayedRevision(machine.environmentId);
      if (relayed <= syncedRevision(machine.environmentId)) continue;
      if (held.some((row) => row.environmentId === machine.environmentId && row.revision >= relayed)) continue;
      markSynced(machine.environmentId, relayed);
      changed = true;
    }
    if (changed) notify();
  }

  function syncNow(): void {
    if (stopped) return;
    const { revision, prefs } = readNotificationPrefs();
    for (const machine of deps.paired()) {
      if (shouldSend(machine.environmentId, revision)) void sendTo(machine, revision, prefs);
      if (shouldRelay(machine.environmentId, revision)) void relayTo(machine, revision, prefs);
    }
  }

  const unsubscribePrefs = onNotificationPrefsChange(syncNow);
  const unsubscribeDirectory = deps.directory.onStateChange((state) => {
    if (state !== 'online') return;
    reconcile();
    syncNow();
  });
  const unsubscribeStored = deps.directory.on('prefs-stored', (frame) => waiters.get(frame.requestId)?.(frame));
  const unsubscribeApplied = deps.directory.on('prefs-applied', (frame) => {
    if (frame.revision > syncedRevision(frame.from)) markSynced(frame.from, frame.revision);
    notify();
  });

  return {
    syncNow,
    status,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      stopped = true;
      unsubscribePrefs();
      unsubscribeDirectory();
      unsubscribeStored();
      unsubscribeApplied();
      for (const settle of [...waiters.values()]) settle(null);
      listeners.clear();
    },
  };
}

/** `PUT /api/phones/self/notification-preferences` on a link channel to the machine, with its phone token (follows `removeSelfOver`). */
export function putPrefsOver(connection: Pick<Connection, 'openLink'>): PrefsSyncDeps['send'] {
  return async (machine, revision, prefs, signal) => {
    const stream = await connection.openLink(machine, { signal });
    try {
      const { response } = await requestOnChannel(
        stream,
        {
          method: 'PUT',
          path: '/api/phones/self/notification-preferences',
          headers: { Authorization: `Bearer ${machine.token}`, 'Content-Type': 'application/json' },
          body: encoder.encode(JSON.stringify({ ...prefs, revision })),
        },
        { signal },
      );
      return response.status;
    } finally {
      stream.destroy();
    }
  };
}
