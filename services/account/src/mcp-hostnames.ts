/**
 * MCP relay hostnames: allocation, lookup and release (PAN-5490 W-3; PRD PAN-5058 D-2, D-3).
 *
 * One active hostname per device, sticky until released. A released row is kept, so its label is
 * never allocated again (D-6); account deletion replaces its account and device ids (forget-accounts.ts,
 * PAN-7698). At most MAX_ACTIVE_RELAY_HOSTNAMES active rows per account, checked
 * and inserted in one statement so concurrent claims cannot pass the limit (NFR-8).
 *
 * devices.ts, grants.ts and deletion.ts import the release statements from here, so this module
 * must not import any of them.
 */
import {
  isAllocatableRelayLabel,
  MAX_ACTIVE_RELAY_HOSTNAMES,
  relayHostnameFor,
} from '../../../packages/contracts/src/mcp-relay.ts';
import type { RequestContext } from './env.ts';

export type HostnameContext = Pick<RequestContext, 'env' | 'deps'>;

export interface ActiveHostname {
  label: string;
  hostname: string;
  createdAt: number;
}

export type LabelSource = () => string;

export type ClaimResult = { ok: true; hostname: ActiveHostname; created: boolean } | { ok: false; error: 'hostname_limit' };

const FIRST_ALPHABET = 'abcdefghijklmnopqrstuvwxyz';
const REST_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const LABEL_LENGTH = 12;
/** Largest multiple of 26 below 256: a first byte at or above it is skipped, so the first letter is uniform. */
const FIRST_BYTE_LIMIT = 234;
const MAX_CLAIM_ATTEMPTS = 5;

/**
 * A relay label from random bytes (D-7): the first letter by rejection sampling, then 11 characters
 * from the base32 alphabet. `null` when the bytes run out.
 */
export function labelFromBytes(bytes: Uint8Array): string | null {
  let label = '';
  for (const byte of bytes) {
    if (label.length === 0) {
      if (byte >= FIRST_BYTE_LIMIT) continue;
      label += FIRST_ALPHABET[byte % FIRST_ALPHABET.length];
    } else {
      label += REST_ALPHABET[byte & 31];
    }
    if (label.length === LABEL_LENGTH) return label;
  }
  return null;
}

/** A random allocatable relay label. */
export function randomRelayLabel(): string {
  for (;;) {
    const label = labelFromBytes(crypto.getRandomValues(new Uint8Array(32)));
    if (label !== null && isAllocatableRelayLabel(label)) return label;
  }
}

export async function findActiveHostname(rc: HostnameContext, deviceId: string): Promise<ActiveHostname | null> {
  const row = await rc.env.DB.prepare('SELECT label, created_at FROM mcp_hostnames WHERE device_id = ? AND released_at IS NULL')
    .bind(deviceId)
    .first<{ label: string; created_at: number }>();
  if (row === null) return null;
  return { label: row.label, hostname: relayHostnameFor(row.label), createdAt: row.created_at };
}

function isUniqueViolation(error: unknown): boolean {
  return /UNIQUE/i.test(error instanceof Error ? error.message : String(error));
}

/**
 * The device's active hostname, or a newly allocated one (D-8). A unique failure means another
 * request from the same device won (re-read and return it) or the label is taken (try another).
 */
export async function claimHostname(
  rc: HostnameContext,
  userId: string,
  deviceId: string,
  nextLabel: LabelSource = randomRelayLabel,
): Promise<ClaimResult> {
  const existing = await findActiveHostname(rc, deviceId);
  if (existing !== null) return { ok: true, hostname: existing, created: false };

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const label = nextLabel();
    if (!isAllocatableRelayLabel(label)) continue;
    const now = rc.deps.now();
    let changes: number;
    try {
      const result = await rc.env.DB.prepare(
        'INSERT INTO mcp_hostnames (label, user_id, device_id, created_at) SELECT ?1, ?2, ?3, ?4 ' +
          'WHERE (SELECT COUNT(*) FROM mcp_hostnames WHERE user_id = ?2 AND released_at IS NULL) < ?5',
      )
        .bind(label, userId, deviceId, now, MAX_ACTIVE_RELAY_HOSTNAMES)
        .run();
      changes = result.meta.changes;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const winner = await findActiveHostname(rc, deviceId);
      if (winner !== null) return { ok: true, hostname: winner, created: false };
      continue;
    }
    if (changes === 0) return { ok: false, error: 'hostname_limit' };
    return { ok: true, hostname: { label, hostname: relayHostnameFor(label), createdAt: now }, created: true };
  }
  throw new Error(`claimHostname: no free label after ${MAX_CLAIM_ATTEMPTS} attempts`);
}

export function releaseHostnamesForDevice(rc: HostnameContext, deviceId: string): D1PreparedStatement {
  return rc.env.DB.prepare('UPDATE mcp_hostnames SET released_at = ? WHERE device_id = ? AND released_at IS NULL').bind(
    rc.deps.now(),
    deviceId,
  );
}

export function releaseHostnamesForUser(rc: HostnameContext, userId: string): D1PreparedStatement {
  return rc.env.DB.prepare('UPDATE mcp_hostnames SET released_at = ? WHERE user_id = ? AND released_at IS NULL').bind(
    rc.deps.now(),
    userId,
  );
}

export function releaseHostnamesForGithubId(rc: HostnameContext, githubId: number): D1PreparedStatement {
  return rc.env.DB.prepare(
    'UPDATE mcp_hostnames SET released_at = ? WHERE released_at IS NULL AND user_id IN (SELECT user_id FROM users WHERE github_id = ?)',
  ).bind(rc.deps.now(), githubId);
}
