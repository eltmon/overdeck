/**
 * PAN-6055 WI-14: the plan-usage collector runtime — the units the S2
 * providers, hubs and HTTP sources add to the plan-usage service.
 *
 * Unit ids: `collector:<providerId>` for each collector (Kimi Code, Grok,
 * z.ai, …), and `hub:<sourceId>` / `http:<sourceId>` for each configured
 * source whose kind has a registered poller. The service schedules them with
 * the same backoff, keep-good and manual-refresh rules as its S1 units; this
 * module runs one unit and keeps its account records.
 *
 * Usage access is checked before a collector runs (NFR-5, D-4): `denied`
 * gives one `not_configured` record "Usage access is off" and `ask` on a
 * local reader gives one `needs_consent` record; neither calls `collect`, so
 * nothing is read. Each returned account merges into a record keyed by its
 * `key` (a failed read keeps the last good reading per
 * `plan-usage-records.ts`); accounts not returned are dropped.
 *
 * Hubs (D-8) are external CLIProxy servers read read-only with their own
 * management key (`source-<sourceId>` in the usage credential store): the
 * read never touches the local pool's routing. Each hub account is keyed
 * `<provider>:hub:<sourceId>:<file>` and labelled `<hub label> · <file>`;
 * Grok/xAI accounts are read for their credits, and accounts of any other
 * provider are listed with no usage. A source's own status (a rejected key,
 * an unreachable hub) is `getPlanUsageSourceStatus`.
 *
 * Snapshot assembly lives here too: every provider in the table, routed
 * providers first (D-9), each collector provider's accounts plus any source
 * accounts attributed to it, then one provider per source whose accounts
 * name no known provider, named by its label or "HTTP source <n>" / "Hub <n>"
 * (never the URL or host: the snapshot reaches `read:state` holders).
 */

import { execFile } from 'node:child_process';
import { rm, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PlanUsageAccountStatus, PlanUsageProvider } from '@overdeck/contracts';

import { readPool, type PoolAccount, type ReadPoolOptions, type PoolSnapshot } from '../../../lib/cliproxy-pool.js';
import { loadConfigSync } from '../../../lib/config-yaml/load.js';
import { resolveExecutable, resolveHarnessBinary } from '../../../lib/harness-binary.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { accessGate } from '../../../lib/plan-usage/access.js';
import { SourceReadError, type CollectedAccount, type CollectorContext, type PlanUsageCollector } from '../../../lib/plan-usage/collector.js';
import { PLAN_USAGE_COLLECTORS } from '../../../lib/plan-usage/collectors.js';
import { codexPlanLabel } from '../../../lib/plan-usage/codex.js';
import type { PlanUsageConfig, PlanUsageSourceConfig, PlanUsageSourceKind } from '../../../lib/plan-usage/config.js';
import { readUsageCredential } from '../../../lib/plan-usage/credentials.js';
import { pollHttpSource } from '../../../lib/plan-usage/http-source.js';
import { orderUsageProviders, routedUsageProviders } from '../../../lib/plan-usage/provider-order.js';
import { isUsageProviderId, PLAN_USAGE_PROVIDER_TABLE, providerInfo, type UsageProviderId } from '../../../lib/plan-usage/providers.js';
import {
  PLAN_USAGE_KEEP_GOOD_MS,
  failAccount,
  nativeRecord,
  requestError,
  setNoUsage,
  toAccount,
  withTimeout,
  type AccountRecord,
  type UnitOutcome,
} from './plan-usage-records.js';
import { networkFetch } from '../../../lib/network/outbound.js';

export const USAGE_ACCESS_OFF = 'Usage access is off';
export const USAGE_ACCESS_ASK = "Allow usage access to show this agent's limits.";
export const CLAUDE_ACCESS_OFF_MARKER = 'claude-access-off';
export const HUB_KEY_REJECTED = 'Hub management key rejected';
export const HUB_UNREACHABLE = 'Hub unreachable';
/** A whole hub read (list plus up to 4 usage reads at a time) gives up after this, like the local pool. */
const HUB_READ_TIMEOUT_MS = 60_000;
/** A hub lists at most this many accounts, like an HTTP quota source. */
export const HUB_MAX_ACCOUNTS = 50;


export interface PlanUsageSourceStatus {
  status: 'ok' | 'error' | 'pending';
  error: string | null;
  accounts: number;
}

/** The I/O a collector reaches, besides `now`, `signal` and `config`. */
export type CollectorIo = Pick<CollectorContext, 'fetch' | 'readCredential' | 'execFile' | 'resolveBinary' | 'home'>;

/** A source account names the provider it belongs to; an unknown one forms its own provider. */
export interface SourceAccount extends CollectedAccount {
  provider: string | null;
}

export type SourcePoller = (source: PlanUsageSourceConfig, ctx: CollectorContext) => Promise<SourceAccount[]>;
export type SourcePollers = Partial<Record<PlanUsageSourceKind, SourcePoller>>;

/** The service deps this module reads. */
export interface CollectorRuntimeDeps {
  now: () => number;
  readConfig: () => PlanUsageConfig;
  collectors: readonly PlanUsageCollector[];
  collectorIo: CollectorIo;
  sourcePollers: SourcePollers;
}

const MAX_OUTPUT_BYTES = 256 * 1024;
const EXEC_TIMEOUT_MS = 10_000;

function runFile(file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, env, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ code: 0, stdout, stderr });
        return;
      }
      // A missing binary, a timeout kill or an oversized output rejects; a non-zero exit resolves.
      const exit = (error as NodeJS.ErrnoException & { code?: unknown }).code;
      if (typeof exit !== 'number' || error.killed) {
        reject(error);
        return;
      }
      resolve({ code: exit, stdout, stderr });
    });
  });
}

async function resolveBinary(name: 'gh' | 'muse' | 'antigravity'): Promise<string | null> {
  return name === 'gh' ? resolveExecutable('gh') : resolveHarnessBinary(name);
}

export const defaultCollectorIo: CollectorIo = {
  fetch: (input, init) => networkFetch(String(input), init),
  readCredential: readUsageCredential,
  execFile: runFile,
  resolveBinary,
  home: homedir(),
};

export const defaultCollectorDeps = {
  collectors: PLAN_USAGE_COLLECTORS,
  collectorIo: defaultCollectorIo,
  sourcePollers: { hub: createHubPoller(readPool), http: pollHttpSource } as SourcePollers,
  routedProviders: (): readonly UsageProviderId[] => {
    try {
      return routedUsageProviders(loadConfigSync().config);
    } catch {
      return [];
    }
  },
  setClaudeAccessMarker: async (off: boolean): Promise<void> => {
    const marker = join(getOverdeckHome(), 'cache', 'plan-usage', CLAUDE_ACCESS_OFF_MARKER);
    try {
      if (off) {
        await mkdir(dirname(marker), { recursive: true });
        await writeFile(marker, '', 'utf8');
      } else {
        await rm(marker, { force: true });
      }
    } catch {
      // Best-effort: the next access change writes it again.
    }
  },
};

// ─── Units and records ───────────────────────────────────────────────────────

/** Records by unit id, each keyed by account key. */
const unitRecordMaps = new Map<string, Map<string, AccountRecord>>();
/** Each source's own status by source id. */
const sourceStatuses = new Map<string, PlanUsageSourceStatus>();

export function resetCollectorRuntime(): void {
  unitRecordMaps.clear();
  sourceStatuses.clear();
}

/** A hub's or HTTP source's own status: `pending` before its first read. */
export function getPlanUsageSourceStatus(sourceId: string): PlanUsageSourceStatus {
  return sourceStatuses.get(sourceId) ?? { status: 'pending', error: null, accounts: 0 };
}

/** Every runtime unit id for the current collectors and config sources. */
export function runtimeUnitIds(rt: Pick<CollectorRuntimeDeps, 'collectors' | 'sourcePollers' | 'readConfig'>): string[] {
  const ids = rt.collectors.map((collector) => `collector:${collector.id}`);
  for (const source of rt.readConfig().sources) {
    if (rt.sourcePollers[source.kind]) ids.push(`${source.kind}:${source.id}`);
  }
  return ids;
}

/** Forget the records of units that no longer exist (a removed source). */
export function reconcileRuntimeUnits(ids: readonly string[]): void {
  const keep = new Set(ids);
  for (const id of [...unitRecordMaps.keys()]) {
    if (!keep.has(id)) unitRecordMaps.delete(id);
  }
  const sourceIds = new Set(ids.map((id) => id.slice(id.indexOf(':') + 1)));
  for (const id of [...sourceStatuses.keys()]) {
    if (!sourceIds.has(id)) sourceStatuses.delete(id);
  }
}

/** PAN-7440: a runtime unit's records, and its source's status, from the life before. */
export function restoreRuntimeUnit(unitId: string, records: readonly AccountRecord[], source?: PlanUsageSourceStatus): void {
  unitRecordMaps.set(unitId, new Map(records.map((record) => [record.key, record])));
  if (source) sourceStatuses.set(unitId.slice(unitId.indexOf(':') + 1), source);
}

export function runtimeUnitRecords(unitId: string): AccountRecord[] {
  return [...(unitRecordMaps.get(unitId)?.values() ?? [])];
}

function gateRecord(id: UsageProviderId, status: PlanUsageAccountStatus, error: string): AccountRecord {
  const record = nativeRecord(id, providerInfo(id).name);
  setNoUsage(record, status === 'needs_consent' ? 'unavailable' : 'not_configured', error);
  record.status = status;
  return record;
}

/** The access gate's record for a collector, or null when it may run. */
function gatedRecord(id: UsageProviderId, config: PlanUsageConfig): AccountRecord | null {
  const gate = accessGate(id, config);
  if (gate === 'denied') return gateRecord(id, 'not_configured', USAGE_ACCESS_OFF);
  if (gate === 'needs_consent') return gateRecord(id, 'needs_consent', USAGE_ACCESS_ASK);
  return null;
}

/**
 * Give every collector unit a record before its first read, with no I/O: the
 * gate's record, or a `fetching` placeholder. The first snapshot then lists
 * every provider.
 */
export function seedRuntimeRecords(rt: Pick<CollectorRuntimeDeps, 'collectors' | 'readConfig'>): void {
  const config = rt.readConfig();
  for (const collector of rt.collectors) {
    const unitId = `collector:${collector.id}`;
    if (unitRecordMaps.has(unitId)) continue;
    const record = gatedRecord(collector.id, config) ?? nativeRecord(collector.id, providerInfo(collector.id).name);
    unitRecordMaps.set(unitId, new Map([[record.key, record]]));
  }
}

function sourceProviderId(kind: PlanUsageSourceKind, sourceId: string, provider: string | null): string {
  return provider !== null && isUsageProviderId(provider) ? provider : `${kind}:${sourceId}`;
}

/** Merge one read's accounts into fresh records, keeping each key's last good reading. */
function mergeAccounts(
  prev: Map<string, AccountRecord> | undefined,
  accounts: readonly (CollectedAccount & { provider?: string | null })[],
  providerOf: (account: CollectedAccount & { provider?: string | null }) => string,
  nowMs: number,
  isNative: boolean,
): Map<string, AccountRecord> {
  const next = new Map<string, AccountRecord>();
  for (const account of accounts) {
    const record = prev?.get(account.key) ?? nativeRecord(providerOf(account), account.label);
    record.key = account.key;
    record.provider = providerOf(account);
    record.label = account.label;
    record.isNative = isNative;
    record.fetching = false;
    if (account.email !== null) record.email = account.email;
    if (account.plan !== null) record.plan = account.plan;
    if (account.status === 'ok') {
      record.status = 'ok';
      record.error = null;
      record.source = account.source;
      record.checkedAt = nowMs;
      record.keepGoodMs = PLAN_USAGE_KEEP_GOOD_MS;
      record.good = {
        windows: account.windows,
        credits: account.credits,
        breakdown: [],
        ...(account.balances ? { balances: account.balances } : {}),
        at: nowMs,
      };
    } else if (account.status === 'error') {
      failAccount(record, account.error ?? 'request failed', account.httpStatus ?? 0);
      record.source = account.source ?? record.source;
      record.checkedAt = nowMs;
    } else {
      setNoUsage(record, account.status, account.error);
      // "No plan on this key" must not show the plan's name.
      record.plan = null;
    }
    next.set(account.key, record);
  }
  return next;
}

function isAuthStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

function outcomeOf(accounts: readonly CollectedAccount[]): UnitOutcome {
  const failed = accounts.filter((account) => account.status === 'error');
  if (failed.length === 0) return { ok: true };
  const retries = failed.map((account) => account.retryAfterSec ?? 0);
  const retryAfterSec = Math.max(0, ...retries);
  return {
    ok: false,
    retryAfterSec: retryAfterSec > 0 ? retryAfterSec : null,
    authRejected: failed.some((account) => isAuthStatus(account.httpStatus)),
    throttled: failed.some((account) => account.httpStatus === 429),
  };
}

function contextFor(rt: CollectorRuntimeDeps, signal: AbortSignal, config: PlanUsageConfig): CollectorContext {
  return { ...rt.collectorIo, now: rt.now, signal, config };
}

/**
 * Fail every record of a unit whose read threw or timed out; their good
 * readings follow keep-good (24 h after a 429), and a Retry-After holds the
 * unit's next read.
 */
function failUnit(unitId: string, error: string, httpStatus = 0, retryAfterSec: number | null = null): UnitOutcome {
  for (const record of runtimeUnitRecords(unitId)) {
    record.fetching = false;
    failAccount(record, error, httpStatus);
  }
  return { ok: false, retryAfterSec, authRejected: isAuthStatus(httpStatus), throttled: httpStatus === 429 };
}

async function runCollector(rt: CollectorRuntimeDeps, unitId: string, collector: PlanUsageCollector): Promise<UnitOutcome> {
  const config = rt.readConfig();
  const gated = gatedRecord(collector.id, config);
  if (gated) {
    unitRecordMaps.set(unitId, new Map([[gated.key, gated]]));
    return { ok: true };
  }
  let accounts: CollectedAccount[];
  try {
    accounts = await withTimeout((signal) => collector.collect(contextFor(rt, signal, config)));
  } catch (err) {
    return failUnit(unitId, requestError(err));
  }
  unitRecordMaps.set(unitId, mergeAccounts(unitRecordMaps.get(unitId), accounts, () => collector.id, rt.now(), true));
  return outcomeOf(accounts);
}

async function runSource(rt: CollectorRuntimeDeps, unitId: string, source: PlanUsageSourceConfig, poller: SourcePoller): Promise<UnitOutcome> {
  const config = rt.readConfig();
  let accounts: SourceAccount[];
  try {
    const timeoutMs = source.kind === 'hub' ? HUB_READ_TIMEOUT_MS : undefined;
    accounts = await withTimeout((signal) => poller(source, contextFor(rt, signal, config)), timeoutMs);
  } catch (err) {
    const readError = err instanceof SourceReadError ? err : null;
    const error = readError?.message ?? requestError(err);
    sourceStatuses.set(source.id, { status: 'error', error, accounts: runtimeUnitRecords(unitId).length });
    return failUnit(unitId, error, readError?.httpStatus ?? 0, readError?.retryAfterSec ?? null);
  }
  const providerOf = (account: CollectedAccount & { provider?: string | null }) =>
    sourceProviderId(source.kind, source.id, account.provider ?? null);
  unitRecordMaps.set(unitId, mergeAccounts(unitRecordMaps.get(unitId), accounts, providerOf, rt.now(), false));
  sourceStatuses.set(source.id, { status: 'ok', error: null, accounts: accounts.length });
  // The source answered: an error on one of its accounts (one hub auth file's 429) marks only that
  // account, as for the local pool, and does not back off the source's other accounts.
  return { ok: true };
}

/** Run one runtime unit; an unknown id (a source removed meanwhile) succeeds without reading. */
export async function runRuntimeUnit(unitId: string, rt: CollectorRuntimeDeps): Promise<UnitOutcome> {
  const [kind, id] = [unitId.slice(0, unitId.indexOf(':')), unitId.slice(unitId.indexOf(':') + 1)];
  if (kind === 'collector') {
    const collector = rt.collectors.find((entry) => entry.id === id);
    return collector ? runCollector(rt, unitId, collector) : { ok: true };
  }
  const source = rt.readConfig().sources.find((entry) => entry.id === id && entry.kind === kind);
  const poller = source ? rt.sourcePollers[source.kind] : undefined;
  return source && poller ? runSource(rt, unitId, source, poller) : { ok: true };
}

/** The unit that reads `target`: a provider's collector (or S1 unit), or a source. */
export function unitIdFor(target: { provider: string } | { sourceId: string }, config: PlanUsageConfig): string | null {
  if ('provider' in target) {
    if (target.provider === 'claude' || target.provider === 'codex') return target.provider;
    return isUsageProviderId(target.provider) ? `collector:${target.provider}` : null;
  }
  const source = config.sources.find((entry) => entry.id === target.sourceId);
  return source ? `${source.kind}:${source.id}` : null;
}

// ─── Hubs (D-8) ──────────────────────────────────────────────────────────────

/** "<label>" or "Hub <n>" by 1-based hub order; never the URL or host. */
function hubName(source: PlanUsageSourceConfig, config: PlanUsageConfig): string {
  if (source.label) return source.label;
  const index = config.sources.filter((entry) => entry.kind === 'hub').findIndex((entry) => entry.id === source.id);
  return `Hub ${index + 1}`;
}

function hubProvider(provider: string): string {
  return provider === 'xai' ? 'grok' : provider;
}

function hubAccount(source: PlanUsageSourceConfig, name: string, account: PoolAccount): SourceAccount {
  const provider = hubProvider(account.provider);
  const base = {
    key: `${provider}:hub:${source.id}:${account.name}`,
    label: `${name} · ${account.name.replace(/\.json$/, '')}`,
    email: account.email,
    plan: provider === 'codex' ? codexPlanLabel(account.plan).plan : account.plan,
    source: 'hub' as const,
    provider,
    windows: [],
    credits: null,
  };
  if (account.disabled) return { ...base, status: 'unavailable', error: 'Disabled in CLIProxy', source: null };
  if (account.error !== null) {
    // The pool's own fixed strings, as for local pool accounts; a 429 keeps the last good reading 24 h.
    return { ...base, status: 'error', error: account.error, ...(account.error.startsWith('HTTP 429') ? { httpStatus: 429 } : {}) };
  }
  if (!account.usageRead) return { ...base, status: 'unavailable', error: 'Usage is not read for this account type', source: null };
  if (!account.usage) return { ...base, status: 'error', error: 'unreadable usage response' };
  return { ...base, status: 'ok', error: null, windows: [...account.usage.windows], credits: account.usage.credits };
}

/**
 * The hub poller: reads the hub's pool with its stored management key,
 * read-only (no routing). No key, or a 401/403, is "Hub management key
 * rejected"; no answer (including a refused redirect) is "Hub unreachable".
 */
export function createHubPoller(read: (options: ReadPoolOptions) => Promise<PoolSnapshot>): SourcePoller {
  /** Reads still running, by source id: a read abandoned at its cap must not overlap the next one. */
  const pending = new Map<string, Promise<PoolSnapshot>>();
  return async (source, ctx) => {
    const key = await ctx.readCredential(`source-${source.id}`);
    if (key === null) throw new SourceReadError(HUB_KEY_REJECTED, 401);
    if (pending.has(source.id)) throw new SourceReadError(HUB_UNREACHABLE);
    const reading = read({ baseUrl: source.url, managementKey: key, readGrok: true, signal: ctx.signal });
    pending.set(source.id, reading);
    void reading.catch(() => undefined).finally(() => { if (pending.get(source.id) === reading) pending.delete(source.id); });
    const snapshot = await reading;
    if (!snapshot.managementAvailable) {
      if (snapshot.managementError === 'rejected') throw new SourceReadError(HUB_KEY_REJECTED, 401);
      throw new SourceReadError(HUB_UNREACHABLE);
    }
    const name = hubName(source, ctx.config);
    return snapshot.accounts.slice(0, HUB_MAX_ACCOUNTS).map((account) => hubAccount(source, name, account));
  };
}

// ─── Snapshot assembly ───────────────────────────────────────────────────────

/** Source records attributed to `providerId`, in source order. */
export function sourceRecordsFor(providerId: string, config: PlanUsageConfig): AccountRecord[] {
  return config.sources.flatMap((source) =>
    runtimeUnitRecords(`${source.kind}:${source.id}`).filter((record) => record.provider === providerId));
}

function providerEntry(
  id: string,
  name: string,
  manageUsageUrl: string | null,
  records: readonly AccountRecord[],
  nowMs: number,
): PlanUsageProvider {
  const active = records.find((record) => record.status === 'ok') ?? records[0] ?? null;
  const plan = active?.plan ?? null;
  return {
    id,
    name,
    plan,
    planLong: plan,
    manageUsageUrl,
    activeAccountKey: active?.key ?? null,
    // PAN-6058: only Claude and Codex accounts can be pinned.
    preferredAccountKey: null,
    accounts: records.map((record) => toAccount(record, nowMs)),
  };
}

/**
 * Every provider for the snapshot: the S1 providers from `s1`, each other
 * table provider from its collector and source records, then one provider per
 * source whose accounts name no known provider. Ordered routed-first (D-9).
 */
export function snapshotProviders(
  nowMs: number,
  config: PlanUsageConfig,
  routed: readonly UsageProviderId[],
  s1: (id: 'claude' | 'codex') => PlanUsageProvider,
): PlanUsageProvider[] {
  const byId = new Map<string, PlanUsageProvider>();
  for (const row of PLAN_USAGE_PROVIDER_TABLE) {
    if (row.id === 'claude' || row.id === 'codex') {
      byId.set(row.id, s1(row.id));
      continue;
    }
    const records = [...runtimeUnitRecords(`collector:${row.id}`), ...sourceRecordsFor(row.id, config)];
    byId.set(row.id, providerEntry(row.id, row.name, row.manageUsageUrl, records, nowMs));
  }
  const counts: Record<PlanUsageSourceKind, number> = { hub: 0, http: 0 };
  for (const source of config.sources) {
    counts[source.kind] += 1;
    const id = `${source.kind}:${source.id}`;
    const records = sourceRecordsFor(id, config);
    if (records.length === 0) continue;
    const name = source.label ?? (source.kind === 'http' ? `HTTP source ${counts.http}` : `Hub ${counts.hub}`);
    byId.set(id, providerEntry(id, name, null, records, nowMs));
  }
  return orderUsageProviders([...byId.keys()], routed).map((id) => byId.get(id)!);
}
