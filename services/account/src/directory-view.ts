/**
 * The account page's client for the connect Worker's Directory Durable Object (PRD PAN-4959 WI-5; D-2, D-11).
 *
 * The `DIRECTORY` binding is cross-script: the stub reaches `AccountDirectory` inside overdeck-connect, named
 * by the user id exactly as connect names it. The response shapes are declared structurally here so this
 * Worker never imports connect code (services/connect/src/account-view.ts is the other side).
 */
import type { Env } from './env.ts';

export interface DirectoryMachine {
  environmentId: string;
  label: string;
  online: boolean;
  /** ISO-8601. */
  lastSeenAt: string;
  serverVersion: string;
  deviceId: string;
  /*
   * PAN-7909: what a connect Worker that predates them leaves out. Missing means unknown, never none.
   */
  /** ISO-8601, when the machine first registered. */
  addedAt?: string;
  /** Oldest first, [] for none. */
  connections?: { provider: string; name: string }[];
  /** Webhook addresses that Remove deletes. */
  webhooks?: number;
}

export interface DirectoryRelay {
  /** UTC calendar month, `YYYY-MM`. */
  month: string;
  bytesUsed: number;
  capBytes: number;
  stopped: boolean;
}

export interface DirectoryView {
  /** Oldest first. */
  machines: DirectoryMachine[];
  relay: DirectoryRelay;
}

export type RemoveMachineOutcome = 'removed' | 'unknown' | 'unavailable';

const PATHS = { view: '/account-view', removeMachine: '/remove-machine', deleteAccount: '/delete-account', revokeDevice: '/revoke-device' } as const;

function stubFor(namespace: DurableObjectNamespace, userId: string): DurableObjectStub {
  return namespace.get(namespace.idFromName(userId));
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function isConnection(v: unknown): v is { provider: string; name: string } {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return isString(c.provider) && isString(c.name);
}

function isMachine(v: unknown): v is DirectoryMachine {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    isString(m.environmentId) && isString(m.label) && typeof m.online === 'boolean' &&
    isString(m.lastSeenAt) && isString(m.serverVersion) && isString(m.deviceId) &&
    (m.addedAt === undefined || isString(m.addedAt)) &&
    (m.connections === undefined || (Array.isArray(m.connections) && m.connections.every(isConnection))) &&
    (m.webhooks === undefined || isCount(m.webhooks))
  );
}

function isRelay(v: unknown): v is DirectoryRelay {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return isString(r.month) && isCount(r.bytesUsed) && isCount(r.capBytes) && typeof r.stopped === 'boolean';
}

function isView(v: unknown): v is DirectoryView {
  if (typeof v !== 'object' || v === null) return false;
  const view = v as Record<string, unknown>;
  return Array.isArray(view.machines) && view.machines.every(isMachine) && isRelay(view.relay);
}

/** The account's machines and relay use; null when unbound, on a throw, a non-200 or a body of the wrong shape (FR-12). */
export async function readDirectoryView(env: Env, userId: string): Promise<DirectoryView | null> {
  if (!env.DIRECTORY) return null;
  try {
    const res = await stubFor(env.DIRECTORY, userId).fetch(`https://directory${PATHS.view}`);
    if (res.status !== 200) return null;
    const body: unknown = await res.json();
    return isView(body) ? body : null;
  } catch {
    return null;
  }
}

/** Forgets one machine (FR-7): 200 → removed, 404 → unknown, anything else, a throw or no binding → unavailable. */
export async function removeDirectoryMachine(env: Env, userId: string, environmentId: string): Promise<RemoveMachineOutcome> {
  if (!env.DIRECTORY) return 'unavailable';
  try {
    const res = await stubFor(env.DIRECTORY, userId).fetch(`https://directory${PATHS.removeMachine}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId }),
    });
    if (res.status === 200) return 'removed';
    if (res.status === 404) return 'unknown';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** Empties the account's Directory DO (FR-11). Throws on a non-200 so the deletion job records `last_error` and retries. */
export async function deleteDirectoryAccount(env: Env, userId: string): Promise<void> {
  if (!env.DIRECTORY) throw new Error('directory delete failed: DIRECTORY is not bound');
  const res = await stubFor(env.DIRECTORY, userId).fetch(`https://directory${PATHS.deleteAccount}`, { method: 'POST' });
  if (res.status !== 200) throw new Error(`directory delete failed: HTTP ${res.status}`);
}

/**
 * PAN-5701: closes the revoked device's open directory sockets (machine, phone or connector) at once;
 * `deviceId` null closes every socket of the user. PAN-7699: the directory also deletes its client
 * records. True only when the directory confirmed that with a number in `forgotten`; an older connect
 * Worker answers 200 without it and deletes nothing. On false, the hourly cron pushes again
 * (directory-forget.ts) and the connect Worker's periodic re-check closes the sockets.
 */
export async function pushDeviceRevocation(env: Env, userId: string, deviceId: string | null, attempts = 3): Promise<boolean> {
  if (!env.DIRECTORY) return false;
  // PAN-6231: retry a transient failure a few times instead of dropping it silently. A push that
  // never lands used to leave the directory socket open until its next frame; the connect service's
  // timer re-check is the backstop, but a delivered push closes the socket at once, so it is worth
  // retrying. Bounded: the cron and the re-check still cover a push that never succeeds.
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await stubFor(env.DIRECTORY, userId).fetch(`https://directory${PATHS.revokeDevice}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      });
      if (res.status === 200) {
        const body = (await res.json().catch(() => null)) as { forgotten?: unknown } | null;
        return typeof body?.forgotten === 'number';
      }
      // A 4xx is a permanent rejection (e.g. a malformed request); retrying it only wastes attempts.
      if (res.status >= 400 && res.status < 500) return false;
    } catch {
      // A transient error (network/Durable Object): fall through to the next attempt.
    }
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
