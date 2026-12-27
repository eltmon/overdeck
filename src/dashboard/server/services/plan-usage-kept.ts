/**
 * PAN-7440: a plan-usage unit's readings and schedule survive a restart, in the
 * store of `kept-starts.ts` under `usage:<unit id>`.
 *
 * The mark is a hash of the unit, its usage access and its login: the Claude
 * email, the Codex account, a source's URL. Another login or a withdrawn access
 * gets nothing back, and a native login that is not known is not kept. Account
 * emails are stored, because the pool and the admin route need them; tokens,
 * keys and URLs never are. The file is 0600 in the 0700 Overdeck home.
 */
import { createHash } from 'node:crypto';
import type { PoolSnapshot } from '../../../lib/cliproxy-pool.js';
import { resolveUsageAccess } from '../../../lib/plan-usage/access.js';
import type { PlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { forgetStart, keepStart, keptStart } from './kept-starts.js';
import type { PlanUsageSourceStatus } from './plan-usage-collectors.js';
import type { AccountRecord, UnitState } from './plan-usage-records.js';

export interface KeptUsageUnit {
  state: UnitState;
  records: AccountRecord[];
  /** A hub's or HTTP source's own status. */
  source?: PlanUsageSourceStatus;
  /** The pool unit's reading, for routing and the accounts route. */
  pool?: PoolSnapshot;
}

/** Who is signed in; null when nobody is, or when it is not known. */
export type NativeLogins = Record<'claude' | 'codex', string | null>;

const keyOf = (unitId: string): string => `usage:${unitId}`;

/** Null when it is not known whose reading it is. */
function markOf(unitId: string, logins: NativeLogins, config: PlanUsageConfig): string | null {
  const native = (id: 'claude' | 'codex') => [resolveUsageAccess(id, config), logins[id], id === 'claude' && config.claudePolling];
  let owner: unknown;
  if (unitId === 'claude' || unitId === 'codex') {
    if (logins[unitId] === null) return null;
    owner = native(unitId);
  } else if (unitId === 'pool') {
    // A pool account that is a native login is left out, so the native logins are part of the pool's reading.
    owner = [native('claude'), native('codex')];
  } else {
    const [kind, id] = [unitId.slice(0, unitId.indexOf(':')), unitId.slice(unitId.indexOf(':') + 1)];
    owner = kind === 'collector' ? resolveUsageAccess(id, config) : config.sources.find((source) => source.id === id)?.url;
    if (owner === undefined) return null;
  }
  return createHash('sha256').update(JSON.stringify(['v1', unitId, owner])).digest('hex');
}

export function forgetUsageUnit(unitId: string): void {
  forgetStart(keyOf(unitId));
}

export function keepUsageUnit(unitId: string, logins: NativeLogins, config: PlanUsageConfig, unit: KeptUsageUnit): void {
  const native = unitId === 'claude' || unitId === 'codex' ? unit.records[0]! : null;
  // Never read yet, or its first read is still running.
  if (unit.state.lastAttemptAt === null || native?.status === 'fetching') return;
  const mark = markOf(unitId, logins, config);
  // Without a login that reports usage, a start asks nobody but this computer. The same holds without CLIProxy.
  if (mark === null || native?.status === 'not_configured' || native?.status === 'unavailable' || (unitId === 'pool' && !unit.pool?.managementAvailable)) {
    forgetUsageUnit(unitId);
    return;
  }
  // A copy: the service goes on changing its records.
  keepStart(keyOf(unitId), mark, structuredClone(unit));
}

/** What was kept for these logins, or null. A value of another shape counts as not kept. */
export function restoreUsageUnit(unitId: string, logins: NativeLogins, config: PlanUsageConfig, nowMs: number): KeptUsageUnit | null {
  const mark = markOf(unitId, logins, config);
  const kept = mark === null ? null : keptStart<unknown>(keyOf(unitId), mark)?.value;
  if (!isKeptUnit(kept) || kept.state.lastAttemptAt === null || kept.state.lastAttemptAt > nowMs) return null;
  if ((unitId === 'claude' || unitId === 'codex') && kept.records[0]?.key !== `${unitId}:native`) return null;
  if (unitId === 'pool' && !Array.isArray(kept.pool?.accounts)) return null;
  const { state, records, ...rest } = structuredClone(kept);
  for (const record of records) record.fetching = false;
  // A shorter refresh interval counts at once. The wait after a failure stays as it was.
  if (state.failures === 0) state.nextDueAt = Math.min(state.nextDueAt, kept.state.lastAttemptAt + config.refreshMinutes * 60_000);
  return { state, records, ...rest };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function isRecord(value: unknown): value is AccountRecord {
  if (!isObject(value) || !['key', 'provider', 'label', 'status'].every((field) => typeof value[field] === 'string')) return false;
  const good = value['good'];
  return good === null || (isObject(good) && Array.isArray(good['windows']) && Array.isArray(good['breakdown']) && typeof good['at'] === 'number');
}

function isKeptUnit(value: unknown): value is KeptUsageUnit {
  if (!isObject(value) || !isObject(value['state']) || !Array.isArray(value['records'])) return false;
  const state = value['state'];
  return ['failures', 'nextDueAt', 'lastAttemptAt', 'retryNotBefore', 'authRejections'].every((field) => typeof state[field] === 'number')
    && value['records'].every(isRecord);
}
