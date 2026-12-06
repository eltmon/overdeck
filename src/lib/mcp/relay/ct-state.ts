/**
 * PAN-5496 W-2 (FR-4, FR-7, D-4, D-5, NFR-5): the Certificate Transparency watch state.
 *
 * `<OVERDECK_HOME>/mcp-relay/ct-watch.json` (mode 0600, written through `writeSecret`)
 * holds the time of the last successful CT run and every unknown certificate ever seen
 * for the relay hostname. Unknown certificates are never removed. A missing, unparsable,
 * wrong-version or other-hostname file reads as an empty state, so a hostname change
 * starts clean. Disk is the truth: the route reads `ctAlert` from here, so the warning
 * survives a dashboard restart and a relay switched off.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeSecret } from './cert-store.js';

export const CT_WATCH_FILE = 'ct-watch.json';

export interface CtUnknownCertificate {
  serial: string;
  issuer: string;
  names: string[];
  notBefore: string;
  notAfter: string;
  crtShId: number;
  firstSeenAt: string;
  /** True once the activity entry for this certificate was appended (or found already there). */
  reported: boolean;
}

export interface CtWatchState {
  hostname: string;
  /** ISO time of the last successful CT run; null when none is on record. */
  checkedAt: string | null;
  unknown: CtUnknownCertificate[];
}

const STRING_FIELDS = ['serial', 'issuer', 'notBefore', 'notAfter', 'firstSeenAt'] as const;

function toUnknown(value: unknown): CtUnknownCertificate | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!STRING_FIELDS.every((field) => typeof record[field] === 'string')) return null;
  const { names, crtShId, reported } = record;
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) return null;
  if (typeof crtShId !== 'number' || typeof reported !== 'boolean') return null;
  return {
    serial: record.serial as string,
    issuer: record.issuer as string,
    names: [...(names as string[])],
    notBefore: record.notBefore as string,
    notAfter: record.notAfter as string,
    crtShId,
    firstSeenAt: record.firstSeenAt as string,
    reported,
  };
}

/** D-4: anything unreadable or for another hostname → `{ hostname, checkedAt: null, unknown: [] }`. */
export async function readCtWatchState(dir: string, hostname: string): Promise<CtWatchState> {
  const empty: CtWatchState = { hostname, checkedAt: null, unknown: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(dir, CT_WATCH_FILE), 'utf8'));
  } catch {
    return empty;
  }
  if (typeof parsed !== 'object' || parsed === null) return empty;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || record.hostname !== hostname) return empty;
  const checkedAt = typeof record.checkedAt === 'string' && !Number.isNaN(Date.parse(record.checkedAt)) ? record.checkedAt : null;
  const unknown = Array.isArray(record.unknown)
    ? record.unknown.map(toUnknown).filter((entry): entry is CtUnknownCertificate => entry !== null)
    : [];
  return { hostname, checkedAt, unknown };
}

export async function writeCtWatchState(dir: string, state: CtWatchState): Promise<void> {
  const { hostname, checkedAt, unknown } = state;
  await writeSecret(dir, CT_WATCH_FILE, JSON.stringify({ v: 1, hostname, checkedAt, unknown }, null, 2) + '\n');
}

/** D-5: true while any unknown certificate in the state is unexpired at `now`. */
export function ctStateAlert(state: CtWatchState, now: number): boolean | null {
  if (state.checkedAt === null) return null;
  return state.unknown.some((entry) => Date.parse(entry.notAfter) > now);
}

/** D-5: null = no successful CT run on record; never throws. */
export async function readRelayCtAlert(dir: string, hostname: string, now: number): Promise<boolean | null> {
  try {
    return ctStateAlert(await readCtWatchState(dir, hostname), now);
  } catch {
    return null;
  }
}
