/**
 * PAN-6054: the plan-usage service — the server's merged view of Claude and
 * Codex subscription plan usage.
 *
 * Three source units, each with its own schedule, backoff and timeout:
 *   - `claude` → account `claude:native` (Anthropic OAuth usage, native token);
 *   - `codex`  → account `codex:native` (ChatGPT wham usage, native token);
 *   - `pool`   → every enabled `claude`/`codex` CLIProxy pool account
 *     (`readPool()`), after which reset-first routing is applied to that same
 *     reading (`applyPoolRouting`, D-2) and stored (`setPoolSnapshot`).
 *
 * A 15 s `setTimeout` chain drives everything. Each tick ingests live drops
 * (local files, cheap) and, unless the dashboard is idle (D-8: no interest in
 * 30 min, no running agent, no active conversation; the first tick is never
 * idle), polls each unit whose `nextDueAt` has passed. As each unit settles
 * the snapshot is rebuilt and emitted as `plan_usage.changed` when it changed
 * (D-7, D-18), so a slow pool read never delays the native chips.
 *
 * Failure handling (NFR-3): backoff 30 s × 2ⁿ⁻¹ capped at 15 min, never
 * shorter than `Retry-After`; the last good reading is kept 30 min after its
 * read (24 h after a 429) with `stale: true`; windows whose reset has passed
 * are dropped before every emit. Errors are fixed short strings (NFR-4).
 *
 * The service never refreshes an OAuth token or writes a credential file
 * (NFR-5), never blocks or reroutes a spawn (NFR-1), and makes no model call.
 * Fixture mode (D-9, `OVERDECK_PLAN_USAGE_FIXTURE`) publishes a JSON file
 * and makes no upstream call. The snapshot lives in memory; each unit's readings
 * and schedule are kept over a restart (PAN-7440, `plan-usage-kept.ts`).
 *
 * PAN-6055: the S2 collectors, hubs and HTTP sources run as more units
 * (`plan-usage-collectors.ts`), and the snapshot lists every provider in the
 * table, routed first. Usage access `denied` for Claude or Codex skips that
 * native's token read, poll, live drops and rollouts (D-4).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import {
  PlanUsageSnapshot as PlanUsageSnapshotSchema,
  type PlanUsageBreakdownRow,
  type PlanUsageCredits,
  type PlanUsageProvider,
  type PlanUsageResetCredits,
  type PlanUsageSnapshot,
  type PlanUsageSource,
  type PlanUsageWindow,
} from '@overdeck/contracts';
import { readClaudeAccountEmail, readClaudeOAuthToken, type ClaudeOAuthToken } from '../../../lib/claude-auth.js';
import {
  listPoolAccounts,
  readPool,
  toPoolWindows,
  type PoolAccount,
  type PoolAccountList,
  type PoolSnapshot,
  type ReadPoolOptions,
} from '../../../lib/cliproxy-pool.js';
import { applyPoolRouting, setPoolSnapshot } from '../../../lib/cliproxy-routing.js';
import { listAgentStatesAsync } from '../../../lib/agents/agent-state-read.js';
import { listActiveConversations } from '../../../lib/overdeck/conversations.js';
import { resolveCodexRolloutPath } from '../../../lib/agents/transcript-resolver.js';
import { listLiveCodexSessionIds } from '../../../lib/codex/auth-failure-scan.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { claudePlanLabel, fetchClaudeUsage, parseClaudeOAuthUsage, parseClaudeStatuslineDrop } from '../../../lib/plan-usage/claude.js';
import {
  fetchCodexUsage,
  mergeCodexReading,
  parseCodexRateLimitSnapshot,
  parseCodexWhamUsage,
  readNativeCodexToken,
  readNewestRolloutRateLimits,
  type CodexUsageReading,
  type NativeCodexToken,
} from '../../../lib/plan-usage/codex.js';
import { liveDropDir } from '../../../lib/plan-usage/live-drop.js';
import { readPlanUsageConfig, type PlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { resolveUsageAccess } from '../../../lib/plan-usage/access.js';
import type { PlanUsageCollector } from '../../../lib/plan-usage/collector.js';
import { providerInfo, type UsageProviderId } from '../../../lib/plan-usage/providers.js';
import { getEventStore } from '../event-store.js';
import {
  CLAUDE_NATIVE_TTL_MARGIN_SECONDS,
  CLAUDE_STATUSLINE_DROP,
  CODEX_RESET_CREDIT_DROP,
  listLiveDropsIn,
  writeClaudeNativeCache,
  type LiveDrop,
} from './plan-usage-files.js';
import { forgetUsageUnit, keepUsageUnit, restoreUsageUnit, type NativeLogins } from './plan-usage-kept.js';
import { poolRecord, routingNeedsUsage, routingRanks } from './plan-usage-pool-records.js';
import { maskEmails, redactSnapshotEmails } from './plan-usage-redact.js';
import {
  failAccount,
  httpError,
  mergeLive,
  nativeRecord,
  nextAttempt,
  noteIdentity,
  requestError,
  setNoUsage,
  toAccount,
  withTimeout,
  type AccountRecord,
  type HttpErrorLabels,
  type UnitOutcome,
  type UnitState,
} from './plan-usage-records.js';
import {
  USAGE_ACCESS_OFF,
  defaultCollectorDeps,
  getPlanUsageSourceStatus,
  reconcileRuntimeUnits,
  resetCollectorRuntime,
  restoreRuntimeUnit,
  runRuntimeUnit,
  runtimeUnitIds,
  runtimeUnitRecords,
  seedRuntimeRecords,
  snapshotProviders,
  sourceRecordsFor,
  unitIdFor,
  type CollectorIo,
  type SourcePollers,
} from './plan-usage-collectors.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { currentNetworkLane } from '../../../lib/network/network-call.js';

export {
  CLAUDE_NATIVE_CACHE_FILE,
  CLAUDE_NATIVE_TTL_FILE,
  CLAUDE_NATIVE_TTL_MARGIN_SECONDS,
  CLAUDE_STATUSLINE_DROP,
  listLiveDropsIn,
  writeClaudeNativeCache,
  type LiveDrop,
} from './plan-usage-files.js';
export { redactSnapshotEmails } from './plan-usage-redact.js';
export {
  PLAN_USAGE_BACKOFF_BASE_MS,
  PLAN_USAGE_BACKOFF_MAX_MS,
  PLAN_USAGE_KEEP_GOOD_AFTER_429_MS,
  PLAN_USAGE_KEEP_GOOD_MS,
  PLAN_USAGE_REQUEST_TIMEOUT_MS,
} from './plan-usage-records.js';

export const PLAN_USAGE_TICK_MS = 15_000;
/** The whole pool read (list + up to 4 usage reads at a time, 15 s each) gives up after this. */
export const PLAN_USAGE_POOL_TIMEOUT_MS = 60_000;
export const PLAN_USAGE_MANUAL_MIN_MS = 60_000;
export const PLAN_USAGE_INTEREST_TTL_MS = 30 * 60_000;
export const PLAN_USAGE_LIVE_MAX_AGE_MS = 15 * 60_000;
/** How long a running-agent / active-conversation answer is reused by the idle check. */
export const PLAN_USAGE_IDLE_RECHECK_MS = 60_000;
/** Live Codex rollouts are scanned at most this often (the session list reads every agent state). */
export const PLAN_USAGE_ROLLOUT_SCAN_MS = 60_000;

/** The CLIProxy pool copy of the native Codex login; merged into codex:native, never listed. */
export const CODEX_PRIMARY_POOL_FILE = 'codex-primary.json';

export const PLAN_USAGE_FIXTURE_ENV = 'OVERDECK_PLAN_USAGE_FIXTURE';

type UsageResponse = { status: number; retryAfterSec: number | null; body: unknown };

async function liveCodexRolloutPaths(): Promise<string[]> {
  const ids = (await listLiveCodexSessionIds()).slice(0, 64);
  const paths = await Promise.all(ids.map((id) => resolveCodexRolloutPath(id).catch(() => null)));
  return paths.filter((path): path is string => path !== null);
}

export interface PlanUsageServiceDeps {
  now: () => number;
  emit: (snapshot: PlanUsageSnapshot) => void;
  readConfig: () => PlanUsageConfig;
  readClaudeToken: () => Promise<ClaudeOAuthToken | null>;
  readClaudeEmail: () => Promise<string | null>;
  fetchClaude: (token: string, signal: AbortSignal) => Promise<UsageResponse>;
  readCodexToken: () => Promise<NativeCodexToken | null>;
  fetchCodex: (token: string, accountId: string | null, signal: AbortSignal) => Promise<UsageResponse>;
  readPool: (options?: ReadPoolOptions) => Promise<PoolSnapshot>;
  /** The pool's accounts from the local management API only (no upstream read). */
  listPoolAccounts: () => Promise<PoolAccountList>;
  applyPoolRouting: (snapshot: PoolSnapshot) => Promise<PoolSnapshot>;
  setPoolSnapshot: (snapshot: PoolSnapshot) => void;
  /** A running agent or an active conversation exists (D-8). */
  hasActiveWork: () => Promise<boolean>;
  /** The newest rate-limit reading across live Codex rollouts. */
  readLiveRollouts: () => Promise<{ reading: CodexUsageReading; observedAt: string } | null>;
  /** The files in the live-drop directory. */
  listLiveDrops: () => Promise<LiveDrop[]>;
  /** Write the raw Claude OAuth usage body to claude-native.json for statusline.cjs. */
  writeClaudeCache: (body: unknown, ttlSeconds: number) => Promise<void>;
  /** Absolute path of the fixture snapshot, when fixture mode is on (D-9). */
  fixturePath: () => string | undefined;
  readFile: (path: string) => Promise<string>;
  /** PAN-6055: the S2 collectors, their I/O, the hub/HTTP source pollers and the routed provider order. */
  collectors: readonly PlanUsageCollector[];
  collectorIo: CollectorIo;
  sourcePollers: SourcePollers;
  routedProviders: () => readonly UsageProviderId[];
  /** Write (true) or remove the claude-access-off marker statusline.cjs honours (D-4). */
  setClaudeAccessMarker: (off: boolean) => Promise<void>;
}

const defaultDeps: PlanUsageServiceDeps = {
  now: () => Date.now(),
  emit: (snapshot) => {
    try {
      getEventStore().emitOnly({ type: 'plan_usage.changed', timestamp: new Date().toISOString(), payload: snapshot });
    } catch {
      // Event store not ready yet: the next change republishes.
    }
  },
  readConfig: readPlanUsageConfig,
  readClaudeToken: () => Effect.runPromise(readClaudeOAuthToken()),
  readClaudeEmail: readClaudeAccountEmail,
  fetchClaude: fetchClaudeUsage,
  readCodexToken: readNativeCodexToken,
  fetchCodex: fetchCodexUsage,
  readPool,
  listPoolAccounts,
  applyPoolRouting,
  setPoolSnapshot,
  hasActiveWork: async () => {
    if (listActiveConversations().length > 0) return true;
    const states = await listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') || name.startsWith('ext-') });
    return states.some((state) => state.status === 'running');
  },
  readLiveRollouts: async () => readNewestRolloutRateLimits(await liveCodexRolloutPaths()),
  listLiveDrops: () => listLiveDropsIn(liveDropDir()),
  writeClaudeCache: (body, ttlSeconds) => writeClaudeNativeCache(join(getOverdeckHome(), 'cache', 'plan-usage'), body, ttlSeconds),
  fixturePath: () => process.env[PLAN_USAGE_FIXTURE_ENV] || undefined,
  readFile: (path) => readFile(path, 'utf8'),
  ...defaultCollectorDeps,
};

// ─── State ───────────────────────────────────────────────────────────────────

/** 'claude' | 'codex' | 'pool', or a runtime unit: 'collector:<id>' | 'hub:<sourceId>' | 'http:<sourceId>'. */
type UnitId = string;
const UNITS: readonly UnitId[] = ['claude', 'codex', 'pool'];

let deps: PlanUsageServiceDeps = defaultDeps;
let started = false;
let stopped = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let tickPromise: Promise<void> | null = null;
/** Units whose read is still running; a tick does not start them again. */
const inFlight = new Map<UnitId, Promise<void>>();
/** Units `markPlanUsageDue` made due: the next refresh waits for their read (D-18). */
const awaitOnRefresh = new Set<UnitId>();
/** The claude-access-off marker state last written; null before the first write. */
let claudeMarkerOff: boolean | null = null;
let firstTickDone = false;
let lastInterestAt = Number.NEGATIVE_INFINITY;
let fixtureMode = false;
let published: PlanUsageSnapshot | null = null;
let publishedKey: string | null = null;
/** Account emails by redacted account key; never published. */
let publishedEmails: Record<string, string | null> = {};
let lastRolloutScanAt = Number.NEGATIVE_INFINITY;
/** The last active-work answer for the idle check. */
let activeWorkCheck: { at: number; active: boolean } | null = null;
/** The pool was read upstream once since start (the boot read always happens); a read still running. */
let poolReadOnce = false;
let poolReadPending: Promise<PoolSnapshot> | null = null;
/** The last pool reading, as given to `setPoolSnapshot`. */
let lastPool: PoolSnapshot | null = null;
/** PAN-6058: a fixture-mode switch or redeem, published instead of re-reading the fixture file. */
let fixtureOverride: PlanUsageSnapshot | null = null;
/** Live-drop mtimes already ingested, by file name: an unchanged drop is skipped. */
const seenDrops = new Map<string, number>();

const units = new Map<UnitId, UnitState>();
const NATIVE_LABEL = { claude: 'Claude Code sign-in', codex: 'Codex sign-in' } as const;
let claudeNative: AccountRecord = nativeRecord('claude', NATIVE_LABEL.claude);
let codexNative: AccountRecord = nativeRecord('codex', NATIVE_LABEL.codex);
/** Pool accounts by key, from the latest pool reading (with retained good readings). */
let poolAccounts = new Map<string, AccountRecord>();

function resetState(): void {
  units.clear();
  inFlight.clear();
  awaitOnRefresh.clear();
  claudeMarkerOff = null;
  resetCollectorRuntime();
  for (const id of UNITS) units.set(id, { failures: 0, nextDueAt: 0, lastAttemptAt: null, retryNotBefore: 0, authRejections: 0 });
  claudeNative = nativeRecord('claude', NATIVE_LABEL.claude);
  codexNative = nativeRecord('codex', NATIVE_LABEL.codex);
  poolAccounts = new Map();
  firstTickDone = false;
  lastInterestAt = Number.NEGATIVE_INFINITY;
  fixtureMode = false;
  published = null;
  publishedKey = null;
  publishedEmails = {};
  lastRolloutScanAt = Number.NEGATIVE_INFINITY;
  activeWorkCheck = null;
  poolReadOnce = false;
  poolReadPending = null;
  lastPool = null;
  fixtureOverride = null;
  seenDrops.clear();
}
resetState();

// ─── Snapshot assembly ───────────────────────────────────────────────────────

function planLong(provider: 'claude' | 'codex', plan: string | null): string | null {
  if (plan === null) return null;
  if (provider === 'claude') return `Claude ${plan}`;
  return plan === 'ChatGPT' ? 'ChatGPT' : `ChatGPT ${plan}`;
}

function buildSnapshot(nowMs: number): PlanUsageSnapshot {
  const config = deps.readConfig();
  const s1 = (id: 'claude' | 'codex'): PlanUsageProvider => {
    const info = providerInfo(id);
    const native = info.id === 'claude' ? claudeNative : codexNative;
    const pool = [...poolAccounts.values()]
      .filter((record) => record.provider === info.id)
      .sort((a, b) => (a.routingRank ?? Number.MAX_SAFE_INTEGER) - (b.routingRank ?? Number.MAX_SAFE_INTEGER)
        || a.key.localeCompare(b.key));
    // Without a native login, the first reporting pool, hub or HTTP-source account is active.
    const others = [...pool, ...sourceRecordsFor(id, config)];
    const records = [native, ...others];
    // PAN-6058 (D-2): the pin counts when it names a listed, configured account; only Codex's active account follows it.
    const pinned = config.preferredAccounts[id];
    const preferred = records.find((record) => record.key === pinned && record.status !== 'not_configured') ?? null;
    const s1Active = native.status !== 'not_configured' ? native : others.find((record) => record.status === 'ok') ?? others[0] ?? null;
    const active = id === 'codex' && preferred ? preferred : s1Active;
    const plan = active?.plan ?? null;
    return {
      id: info.id,
      name: info.name,
      plan,
      planLong: planLong(id, plan),
      manageUsageUrl: info.manageUsageUrl,
      activeAccountKey: active?.key ?? null,
      preferredAccountKey: preferred?.key ?? null,
      accounts: records.map((record) => toAccount(record, nowMs)),
    };
  };
  const providers = snapshotProviders(nowMs, config, deps.routedProviders(), s1);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    refreshMinutes: config.refreshMinutes,
    claudePolling: config.claudePolling,
    providers,
  };
}

/** Everything but `generatedAt`, so an unchanged rebuild is recognized as unchanged (D-7). */
function changeKey(snapshot: PlanUsageSnapshot): string {
  const { generatedAt: _generatedAt, ...rest } = snapshot;
  return JSON.stringify(rest);
}

/**
 * Publish `full` without emails: the read model, its events (`/ws/rpc`,
 * `/events/stream`) and every route see only the redacted copy, so no
 * non-admin credential can receive an email. The emails stay in this
 * process, keyed by the redacted account key, for the admin-only
 * `GET /api/plan-usage/emails`.
 */
function publishSnapshot(full: PlanUsageSnapshot, force = false): PlanUsageSnapshot {
  const emails: Record<string, string | null> = {};
  for (const provider of full.providers) {
    for (const account of provider.accounts) emails[maskEmails(account.key)] = account.email;
  }
  publishedEmails = emails;
  const next = redactSnapshotEmails(full);
  const key = changeKey(next);
  if (!force && published !== null && key === publishedKey) return published;
  published = next;
  publishedKey = key;
  deps.emit(next);
  return next;
}

function publish(): void {
  if (fixtureMode) return;
  publishSnapshot(buildSnapshot(deps.now()));
}

// ─── Upstream reads ──────────────────────────────────────────────────────────

const HTTP_LABELS: Record<'claude' | 'codex', HttpErrorLabels> = {
  claude: { providerName: 'Anthropic', signInApp: 'Claude Code' },
  codex: { providerName: 'OpenAI', signInApp: 'Codex' },
};

/** Turn an upstream response into an outcome, updating `record` (read is the provider's parsed reading). */
function applyResponse(
  record: AccountRecord,
  labels: HttpErrorLabels,
  response: UsageResponse,
  parse: (body: unknown) => {
    windows: PlanUsageWindow[]; credits: PlanUsageCredits | null; breakdown?: PlanUsageBreakdownRow[]; resetCredits?: PlanUsageResetCredits | null;
  } | null,
  nowMs: number,
): UnitOutcome {
  if (response.status < 200 || response.status > 299) {
    failAccount(record, httpError(labels, response.status), response.status);
    return { ok: false, retryAfterSec: response.retryAfterSec, throttled: response.status === 429 };
  }
  const reading = parse(response.body);
  if (!reading) {
    failAccount(record, 'unreadable usage response');
    return { ok: false, retryAfterSec: null };
  }
  record.status = 'ok';
  record.error = null;
  record.needsSignIn = false;
  record.source = 'oauth';
  record.checkedAt = nowMs;
  record.good = {
    windows: reading.windows, credits: reading.credits, breakdown: reading.breakdown ?? [], resetCredits: reading.resetCredits ?? null, at: nowMs,
  };
  return { ok: true };
}

/** Usage access is off for a native: nothing of that login is read (D-4). */
function nativeDenied(id: 'claude' | 'codex'): boolean {
  return resolveUsageAccess(id, deps.readConfig()) === 'denied';
}

async function pollClaude(): Promise<UnitOutcome> {
  const record = claudeNative;
  if (nativeDenied('claude')) {
    setNoUsage(record, 'not_configured', USAGE_ACCESS_OFF);
    return { ok: true };
  }
  const token = await deps.readClaudeToken();
  if (!token) {
    setNoUsage(record, 'not_configured', null);
    return { ok: true };
  }
  record.plan = claudePlanLabel(token.subscriptionType, token.rateLimitTier).plan;
  const email = await deps.readClaudeEmail().catch(() => null);
  noteIdentity(record, email?.toLowerCase() ?? null);
  if (email !== null) record.email = email;
  if (!deps.readConfig().claudePolling) {
    // Polling off: no Anthropic request. Only statusline drops fill the account.
    if (record.source !== 'statusline') setNoUsage(record, 'unavailable', 'Claude polling is off');
    return { ok: true };
  }
  try {
    const response = await withTimeout((signal) => deps.fetchClaude(token.accessToken, signal));
    const nowMs = deps.now();
    const outcome = applyResponse(record, HTTP_LABELS.claude, response, (body) => parseClaudeOAuthUsage(body, nowMs), nowMs);
    if (outcome.ok) {
      await deps.writeClaudeCache(response.body, deps.readConfig().refreshMinutes * 60 + CLAUDE_NATIVE_TTL_MARGIN_SECONDS);
    }
    return outcome;
  } catch (err) {
    failAccount(record, requestError(err));
    return { ok: false, retryAfterSec: null };
  }
}

const codexLogin = (token: NativeCodexToken | null): string | null =>
  (token?.mode === 'oauth' ? token.accountId ?? token.email?.toLowerCase() ?? null : null);

async function pollCodex(): Promise<UnitOutcome> {
  const record = codexNative;
  if (nativeDenied('codex')) {
    setNoUsage(record, 'not_configured', USAGE_ACCESS_OFF);
    return { ok: true };
  }
  const token = await deps.readCodexToken();
  if (!token) {
    setNoUsage(record, 'not_configured', null);
    return { ok: true };
  }
  if (token.mode === 'api-key') {
    setNoUsage(record, 'unavailable', 'API-key login has no plan usage');
    return { ok: true };
  }
  noteIdentity(record, codexLogin(token));
  record.email = token.email;
  try {
    const response = await withTimeout((signal) => deps.fetchCodex(token.accessToken, token.accountId, signal));
    let plan = null as string | null;
    const outcome = applyResponse(record, HTTP_LABELS.codex, response, (body) => {
      const reading = parseCodexWhamUsage(body);
      plan = reading?.plan ?? null;
      return reading;
    }, deps.now());
    if (outcome.ok && plan !== null) record.plan = plan;
    return outcome;
  } catch (err) {
    failAccount(record, requestError(err));
    return { ok: false, retryAfterSec: null };
  }
}

/**
 * Pool accounts that are the native login again: CLIProxy's copy of the
 * Codex login (codex-primary.json), or an account with the native login's
 * email. Their usage is not read upstream a second time.
 */
async function duplicateOfNative(): Promise<(account: PoolAccount) => boolean> {
  const claudeEmail = (claudeNative.email
    ?? (nativeDenied('claude') ? null : await deps.readClaudeEmail().catch(() => null)))?.toLowerCase() ?? null;
  const codexToken = codexNative.email === null && !nativeDenied('codex') ? await deps.readCodexToken().catch(() => null) : null;
  const codexEmail = (codexNative.email ?? (codexToken?.mode === 'oauth' ? codexToken.email : null))?.toLowerCase() ?? null;
  return (account) => {
    if (account.provider === 'codex' && account.name === CODEX_PRIMARY_POOL_FILE) return true;
    const email = account.email?.toLowerCase() ?? null;
    if (email === null) return false;
    return (account.provider === 'claude' && email === claudeEmail) || (account.provider === 'codex' && email === codexEmail);
  };
}

/** Give a duplicate account the native login's reading, so routing can still rank it. */
function fromNative(account: PoolAccount): PoolAccount {
  const native = account.provider === 'claude' ? claudeNative : codexNative;
  if (account.disabled || native.good === null || native.status === 'not_configured') return account;
  const { windows, credits, breakdown, resetCredits } = native.good;
  return {
    ...account,
    ...toPoolWindows(windows, false),
    usage: { windows: [...windows], credits, breakdown: [...breakdown], resetCredits: resetCredits ?? null },
    usageRead: true,
    error: null,
  };
}

async function pollPool(): Promise<UnitOutcome> {
  let snapshot: PoolSnapshot;
  const isDuplicate = await duplicateOfNative();
  try {
    // Nobody looking: read upstream only when routing needs it (after the first read at boot).
    const nowMs = deps.now();
    if (poolReadOnce && nowMs - lastInterestAt > PLAN_USAGE_INTEREST_TTL_MS) {
      const list = await deps.listPoolAccounts();
      if (!list.managementAvailable || !routingNeedsUsage(list.accounts)) return { ok: true };
    }
    // A read abandoned at the 60 s cap may still be running: never start a second one beside it.
    if (poolReadPending) throw new Error('previous pool read still running');
    const read = (poolReadPending = deps.readPool({ skipUsage: isDuplicate }));
    void read.catch(() => undefined).finally(() => { if (poolReadPending === read) poolReadPending = null; });
    snapshot = await withTimeout(() => read, PLAN_USAGE_POOL_TIMEOUT_MS);
    poolReadOnce = true;
  } catch (err) {
    for (const record of poolAccounts.values()) failAccount(record, requestError(err));
    return { ok: false, retryAfterSec: null };
  }
  snapshot = { ...snapshot, accounts: snapshot.accounts.map((account) => (isDuplicate(account) ? fromNative(account) : account)) };
  if (snapshot.managementAvailable) snapshot = await deps.applyPoolRouting(snapshot);
  deps.setPoolSnapshot(snapshot);
  lastPool = snapshot;
  const nowMs = deps.now();
  const ranks = routingRanks(snapshot.accounts);
  // A duplicate of a native login (codex-primary.json, or the same email) lends the native account its rank.
  const rankOf = (provider: string) =>
    snapshot.accounts.filter((account) => account.provider === provider && isDuplicate(account))
      .map((account) => ranks.get(account.name))
      .find((rank) => rank !== undefined) ?? null;
  claudeNative.routingRank = rankOf('claude');
  codexNative.routingRank = rankOf('codex');
  const next = new Map<string, AccountRecord>();
  for (const account of snapshot.accounts) {
    if (account.provider !== 'claude' && account.provider !== 'codex') continue;
    if (isDuplicate(account)) continue;
    const key = `${account.provider}:pool:${account.name}`;
    next.set(key, poolRecord(account, ranks.get(account.name) ?? null, nowMs, poolAccounts.get(key)));
  }
  poolAccounts = next;
  return { ok: true };
}

const POLLERS: Partial<Record<UnitId, () => Promise<UnitOutcome>>> = { claude: pollClaude, codex: pollCodex, pool: pollPool };

function unitRecords(id: UnitId): AccountRecord[] {
  if (id === 'claude') return [claudeNative];
  if (id === 'codex') return [codexNative];
  if (id === 'pool') return [...poolAccounts.values()];
  return runtimeUnitRecords(id);
}

/** Every unit for the current config: the S1 units and the runtime units, with schedule state for each. */
function allUnitIds(): UnitId[] {
  const ids = [...UNITS, ...runtimeUnitIds(deps)];
  reconcileRuntimeUnits(ids);
  for (const id of [...units.keys()]) if (!ids.includes(id) && units.delete(id)) forgetUsageUnit(id);
  for (const id of ids) if (!units.has(id)) units.set(id, { failures: 0, nextDueAt: 0, lastAttemptAt: null, retryNotBefore: 0, authRejections: 0 });
  seedRuntimeRecords(deps);
  return ids;
}

/** PAN-7440: for the next start. The three S1 units share logins and ranks, so a run of one keeps them all. */
function keepUnit(ran: UnitId): void {
  const logins: NativeLogins = { claude: claudeNative.identity, codex: codexNative.identity };
  for (const id of UNITS.includes(ran) ? UNITS : [ran]) {
    keepUsageUnit(id, logins, deps.readConfig(), {
      state: units.get(id)!,
      records: unitRecords(id),
      ...(id === 'pool' && lastPool ? { pool: lastPool } : {}),
      ...(/^(hub|http):/.test(id) ? { source: getPlanUsageSourceStatus(id.slice(id.indexOf(':') + 1)) } : {}),
    });
  }
}

/** PAN-7440: before the first publish, what the life before read for these logins, and when each unit is due. */
function restoreUnits(logins: NativeLogins): void {
  const config = deps.readConfig();
  const nowMs = deps.now();
  for (const id of allUnitIds()) {
    const kept = restoreUsageUnit(id, logins, config, nowMs);
    if (!kept) continue;
    units.set(id, kept.state);
    if (id === 'claude') claudeNative = kept.records[0]!;
    else if (id === 'codex') codexNative = kept.records[0]!;
    else if (id === 'pool') {
      poolAccounts = new Map(kept.records.map((record) => [record.key, record]));
      deps.setPoolSnapshot((lastPool = kept.pool!));
      // An overdue pool is read at the start although nobody looks, like after a first start.
      poolReadOnce = kept.state.nextDueAt > nowMs;
    } else restoreRuntimeUnit(id, kept.records, kept.source);
  }
}

/** Poll one unit, schedule its next attempt (backoff on failure), then publish. */
async function runUnit(id: UnitId): Promise<void> {
  const state = units.get(id)!;
  state.lastAttemptAt = deps.now();
  let outcome: UnitOutcome;
  try {
    const poll = POLLERS[id];
    outcome = await (poll ? poll() : runRuntimeUnit(id, deps));
  } catch {
    outcome = { ok: false, retryAfterSec: null };
  }
  Object.assign(state, nextAttempt(state, outcome, deps.now(), deps.readConfig().refreshMinutes));
  for (const record of unitRecords(id)) record.fetching = false;
  if (units.get(id) === state) keepUnit(id);
  if (!stopped) publish();
}

// ─── Local sources: cache file, live drops, rollouts ──────────────────────────

function codexReadingOf(record: AccountRecord): CodexUsageReading | null {
  if (record.good === null) return null;
  return { windows: [...record.good.windows], credits: record.good.credits, plan: record.plan, limitReached: false };
}

/** A Codex live reading counts only for a native OAuth login (agents share its auth.json). */
function codexAcceptsLive(): boolean {
  return codexNative.status !== 'not_configured' && codexNative.status !== 'unavailable';
}

function mergeCodexLive(reading: CodexUsageReading, source: PlanUsageSource, observedAt: number, direct = false): void {
  const merged = mergeCodexReading(codexReadingOf(codexNative), reading);
  if (merged.plan !== null) codexNative.plan = merged.plan;
  mergeLive(codexNative, merged.windows, merged.credits, source, observedAt, direct);
}

/** Ingest fresh live drops: the Claude statusline drop and the newest Codex app-server drop. */
async function ingestLiveDrops(nowMs: number): Promise<void> {
  let drops: LiveDrop[];
  try {
    drops = await deps.listLiveDrops();
  } catch {
    return;
  }
  // A per-agent Codex drop older than the live window belongs to an agent that stopped: delete it.
  for (const drop of drops) {
    if (drop.name.startsWith('codex-') && nowMs - drop.mtimeMs > PLAN_USAGE_LIVE_MAX_AGE_MS) {
      seenDrops.delete(drop.name);
      void drop.remove();
    }
  }
  const fresh = drops.filter((drop) => nowMs - drop.mtimeMs <= PLAN_USAGE_LIVE_MAX_AGE_MS && seenDrops.get(drop.name) !== drop.mtimeMs);

  const statusline = fresh.find((drop) => drop.name === CLAUDE_STATUSLINE_DROP);
  if (statusline && !nativeDenied('claude')) {
    seenDrops.set(statusline.name, statusline.mtimeMs);
    const reading = parseClaudeStatuslineDrop(await statusline.read());
    // A drop never refills a login that is gone; the next poll would clear it again.
    const accepts = claudeNative.status !== 'not_configured';
    if (reading && accepts && statusline.mtimeMs > (claudeNative.checkedAt ?? Number.NEGATIVE_INFINITY)) {
      mergeLive(claudeNative, reading.windows, reading.credits, 'statusline', statusline.mtimeMs);
    }
  }

  const codex = fresh
    .filter((drop) => drop.name.startsWith('codex-'))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (codex && !nativeDenied('codex')) {
    seenDrops.set(codex.name, codex.mtimeMs);
    const reading = parseCodexRateLimitSnapshot(await codex.read());
    if (reading && codexAcceptsLive() && codex.mtimeMs > (codexNative.checkedAt ?? Number.NEGATIVE_INFINITY)) {
      mergeCodexLive(reading, 'app-server', codex.mtimeMs, codex.name === CODEX_RESET_CREDIT_DROP);
    }
  }
}

/** Merge the newest live-rollout rate limits into codex:native, at most once a minute. */
async function ingestRollouts(nowMs: number): Promise<void> {
  if (nowMs - lastRolloutScanAt < PLAN_USAGE_ROLLOUT_SCAN_MS) return;
  lastRolloutScanAt = nowMs;
  if (!codexAcceptsLive() || nativeDenied('codex')) return;
  try {
    const newest = await deps.readLiveRollouts();
    if (!newest) return;
    const observedAt = Date.parse(newest.observedAt);
    if (Number.isNaN(observedAt) || observedAt <= (codexNative.checkedAt ?? Number.NEGATIVE_INFINITY)) return;
    mergeCodexLive(newest.reading, 'rollout', observedAt);
  } catch {
    // A rollout scan is best-effort; the next scan retries.
  }
}

// ─── Scheduler ───────────────────────────────────────────────────────────────

/**
 * Idle: no client interest for 30 min, no running agent, no active
 * conversation. Interest counts at once; the active-work check lists every
 * agent state, so its answer is reused for PLAN_USAGE_IDLE_RECHECK_MS.
 */
async function isIdle(nowMs: number): Promise<boolean> {
  if (nowMs - lastInterestAt <= PLAN_USAGE_INTEREST_TTL_MS) return false;
  if (activeWorkCheck !== null && nowMs - activeWorkCheck.at < PLAN_USAGE_IDLE_RECHECK_MS) return !activeWorkCheck.active;
  let active: boolean;
  try {
    active = await deps.hasActiveWork();
  } catch {
    active = true;
  }
  activeWorkCheck = { at: nowMs, active };
  return !active;
}

/** Write or remove the claude-access-off marker when Claude's access changes (D-4). */
async function syncClaudeMarker(): Promise<void> {
  const off = nativeDenied('claude');
  if (off === claudeMarkerOff) return;
  claudeMarkerOff = off;
  await deps.setClaudeAccessMarker(off).catch(() => undefined);
}

/**
 * PAN-7396: in low-data mode no unit reads upstream by itself (some run a CLI
 * that asks its provider). The units stay due and their last readings stay
 * published. What a person asks for runs in the foreground lane and reads.
 */
function upstreamPaused(): boolean {
  return isLowData() && currentNetworkLane() !== 'foreground';
}

async function tickOnce(): Promise<void> {
  const nowMs = deps.now();
  await syncClaudeMarker();
  await ingestLiveDrops(nowMs);
  await ingestRollouts(nowMs);
  const paused = upstreamPaused();
  if (paused) {
    // Never read since the start: say why, instead of "fetching" for as long as the mode lasts.
    for (const record of allUnitIds().flatMap(unitRecords)) if (record.status === 'fetching') failAccount(record, 'Not read: low-data mode is on');
  }
  const due = allUnitIds().filter((id) => !paused && units.get(id)!.nextDueAt <= nowMs && !inFlight.has(id));
  // The idle check reads every agent state, so it runs only when a unit is due.
  const idle = due.length > 0 && firstTickDone ? await isIdle(nowMs) : false;
  firstTickDone = true;
  if (!idle) {
    const runs = due.map((id) => {
      const done = runUnit(id).finally(() => inFlight.delete(id));
      inFlight.set(id, done);
      return { id, done };
    });
    // The pool and runtime units (many requests, CLIs) settle and publish on
    // their own, so a slow one never holds up the next tick or the native reads.
    await Promise.all(runs.filter((run) => run.id === 'claude' || run.id === 'codex').map((run) => run.done));
  }
  // Republish when only the clock changed the snapshot (a window's reset passed).
  if (!stopped) publish();
}

/** Run one tick; a tick that starts while another runs waits for it instead of overlapping. */
async function runTick(): Promise<void> {
  while (tickPromise) await tickPromise;
  const promise = tickOnce().catch((err: unknown) => {
    console.warn('[plan-usage] tick failed:', err instanceof Error ? err.message : String(err));
  });
  tickPromise = promise;
  try {
    await promise;
  } finally {
    if (tickPromise === promise) tickPromise = null;
  }
}

function schedule(delayMs: number): void {
  if (stopped) return;
  timer = setTimeout(() => {
    void runTick().finally(() => schedule(PLAN_USAGE_TICK_MS));
  }, delayMs);
  timer.unref?.();
}

// ─── Fixture mode (D-9) ──────────────────────────────────────────────────────

async function publishFixture(path: string): Promise<PlanUsageSnapshot | null> {
  // PAN-6058: a fixture switch or redeem stays published; the widget's mount refresh must not undo it.
  if (fixtureOverride) return publishOverride(fixtureOverride);
  try {
    const decoded = Schema.decodeUnknownSync(PlanUsageSnapshotSchema)(JSON.parse(await deps.readFile(path)));
    const snapshot: PlanUsageSnapshot = {
      ...decoded,
      providers: decoded.providers.map((provider) => ({
        ...provider,
        accounts: provider.accounts.map((account) => ({ ...account, source: 'fixture' as const })),
      })),
    };
    return publishSnapshot(snapshot, true);
  } catch (err) {
    console.warn('[plan-usage] fixture unreadable:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** Account emails by redacted account key, for the admin-only emails route (D-16). */
export function getPlanUsageAccountEmails(): Record<string, string | null> {
  return { ...publishedEmails };
}

/** PAN-6058: fixture mode is on; every S5 action answers from the fixture. */
export function isPlanUsageFixtureMode(): boolean {
  return fixtureMode;
}

/** PAN-6058: the service runs in this process (the primary dashboard; never a peer). */
export function isPlanUsageServiceRunning(): boolean {
  return started && !stopped;
}

/** The latest published snapshot (no emails); null before the service first publishes. */
export function getPlanUsageSnapshot(): PlanUsageSnapshot | null {
  return published;
}

/** A client is looking (GET or refresh): keeps the poller out of idle for 30 min. */
export function notePlanUsageInterest(): void {
  lastInterestAt = deps.now();
}

/**
 * Refresh now. `manual: true` makes due every unit whose last attempt is older
 * than 60 s, marks its accounts `fetching` (emitted), runs one tick and
 * resolves with the snapshot. A unit attempted within the last 60 s is not
 * polled again; `minAgeMs` widens those 60 s.
 */
export async function refreshPlanUsage({ manual, minAgeMs = PLAN_USAGE_MANUAL_MIN_MS }: { manual: boolean; minAgeMs?: number }): Promise<PlanUsageSnapshot | null> {
  notePlanUsageInterest();
  if (fixtureMode) {
    const path = deps.fixturePath();
    return path ? publishFixture(path) : published;
  }
  if (!started) return published;
  if (manual && !upstreamPaused()) {
    const nowMs = deps.now();
    for (const id of allUnitIds()) {
      const state = units.get(id)!;
      if (state.lastAttemptAt !== null && nowMs - state.lastAttemptAt < minAgeMs) continue;
      if (nowMs < state.retryNotBefore) continue;
      // Every unit keeps its failure backoff on manual refresh (PAN-6606); only a healthy unit's
      // 60 s floor above lets a refresh read early.
      if (state.failures > 0 && nowMs < state.nextDueAt) continue;
      state.nextDueAt = nowMs;
      for (const record of unitRecords(id)) {
        if (record.status !== 'not_configured') record.fetching = true;
      }
    }
    publish();
  }
  await runTick();
  const marked = [...awaitOnRefresh].map((id) => inFlight.get(id)).filter((run) => run !== undefined);
  awaitOnRefresh.clear();
  await Promise.all(marked);
  return published;
}

/**
 * Make one provider's or source's unit due now, clearing its 60 s manual
 * floor (a provider Retry-After still holds), so a consent, key or source
 * change reads at once; the next refresh waits for that read (D-18).
 */
export function markPlanUsageDue(target: { provider: string } | { sourceId: string }): void {
  const id = unitIdFor(target, deps.readConfig());
  if (id === null) return;
  allUnitIds();
  const state = units.get(id);
  if (!state) return;
  state.nextDueAt = Math.max(deps.now(), state.retryNotBefore);
  state.lastAttemptAt = null;
  state.authRejections = 0;
  awaitOnRefresh.add(id);
}

/**
 * PAN-6058: read the pool upstream now and re-rank it (a switch must take
 * effect at once), ignoring the 60 s manual floor but never Retry-After. A
 * pool read already running may have ranked without the new pin, so it is
 * awaited first and then the pool is read once more. Answers the published
 * snapshot; in fixture mode makes no read.
 */
export async function refreshPoolNow(): Promise<PlanUsageSnapshot | null> {
  if (fixtureMode) return published;
  notePlanUsageInterest();
  // A tick may start another pool run while we wait; never overwrite a run in flight.
  for (let running = inFlight.get('pool'); running; running = inFlight.get('pool')) await running.catch(() => undefined);
  if (!started || stopped || deps.now() < units.get('pool')!.retryNotBefore) return published;
  for (const record of unitRecords('pool')) record.fetching = true;
  publish();
  const run = runUnit('pool').finally(() => inFlight.delete('pool'));
  inFlight.set('pool', run);
  await run;
  return published;
}

/** PAN-6058: fixture mode only — publish `snapshot` (a switch or redeem) and keep publishing it. */
export function publishPlanUsageOverride(snapshot: PlanUsageSnapshot): PlanUsageSnapshot {
  if (!fixtureMode) throw new Error('publishPlanUsageOverride is for fixture mode only');
  fixtureOverride = snapshot;
  return publishOverride(snapshot);
}

/** An override is already redacted: keep the fixture's emails for the admin emails route. */
function publishOverride(snapshot: PlanUsageSnapshot): PlanUsageSnapshot {
  const emails = publishedEmails;
  const next = publishSnapshot(snapshot, true);
  publishedEmails = emails;
  return next;
}

/**
 * Start the service: emit the initial snapshot (kept readings, else natives `fetching`, or
 * `not_configured` without a credential; no pool accounts yet, D-18), then
 * tick at once and every 15 s. In fixture mode publish the fixture only.
 * Returns the stop function. A second start is a no-op.
 */
export function startPlanUsageService(overrides: Partial<PlanUsageServiceDeps> = {}): () => void {
  if (started) return stopPlanUsageService;
  started = true;
  stopped = false;
  deps = { ...defaultDeps, ...overrides };
  const fixture = deps.fixturePath();
  if (fixture) {
    fixtureMode = true;
    void publishFixture(fixture);
    return stopPlanUsageService;
  }
  void (async () => {
    const [claudeToken, codexToken] = await Promise.all([
      nativeDenied('claude') ? null : deps.readClaudeToken().catch(() => null),
      nativeDenied('codex') ? null : deps.readCodexToken().catch(() => null),
    ]);
    const claudeEmail = claudeToken ? await deps.readClaudeEmail().catch(() => null) : null;
    if (stopped) return;
    restoreUnits({ claude: claudeEmail?.toLowerCase() ?? null, codex: codexLogin(codexToken) });
    if (!claudeToken) setNoUsage(claudeNative, 'not_configured', nativeDenied('claude') ? USAGE_ACCESS_OFF : null);
    if (!codexToken) setNoUsage(codexNative, 'not_configured', nativeDenied('codex') ? USAGE_ACCESS_OFF : null);
    publish();
    schedule(0);
  })();
  return stopPlanUsageService;
}

function stopPlanUsageService(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Test seam: stop, forget all state and restore the default deps. */
export function resetPlanUsageServiceForTests(overrides: Partial<PlanUsageServiceDeps> = {}): void {
  stopPlanUsageService();
  started = false;
  stopped = false;
  tickPromise = null;
  deps = { ...defaultDeps, ...overrides };
  resetState();
}
