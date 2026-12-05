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
 * and makes no upstream call. The snapshot lives in memory only.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import {
  PlanUsageSnapshot as PlanUsageSnapshotSchema,
  type PlanUsageAccount,
  type PlanUsageAccountStatus,
  type PlanUsageBreakdownRow,
  type PlanUsageCredits,
  type PlanUsageProvider,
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
import { listConversations } from '../../../lib/overdeck/conversations.js';
import { resolveCodexRolloutPath } from '../../../lib/agents/transcript-resolver.js';
import { listLiveCodexSessionIds } from '../../../lib/codex/auth-failure-scan.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { claudePlanLabel, fetchClaudeUsage, parseClaudeOAuthUsage, parseClaudeStatuslineDrop } from '../../../lib/plan-usage/claude.js';
import {
  codexPlanLabel,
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
import { PLAN_USAGE_PROVIDERS } from '../../../lib/plan-usage/plan-capacity.js';
import { getEventStore } from '../event-store.js';

export const PLAN_USAGE_TICK_MS = 15_000;
export const PLAN_USAGE_REQUEST_TIMEOUT_MS = 10_000;
/** The whole pool read (list + up to 4 usage reads at a time, 15 s each) gives up after this. */
export const PLAN_USAGE_POOL_TIMEOUT_MS = 60_000;
export const PLAN_USAGE_MANUAL_MIN_MS = 60_000;
export const PLAN_USAGE_BACKOFF_BASE_MS = 30_000;
export const PLAN_USAGE_BACKOFF_MAX_MS = 15 * 60_000;
export const PLAN_USAGE_KEEP_GOOD_MS = 30 * 60_000;
export const PLAN_USAGE_KEEP_GOOD_AFTER_429_MS = 24 * 60 * 60_000;
export const PLAN_USAGE_INTEREST_TTL_MS = 30 * 60_000;
export const PLAN_USAGE_LIVE_MAX_AGE_MS = 15 * 60_000;
/** How long a running-agent / active-conversation answer is reused by the idle check. */
export const PLAN_USAGE_IDLE_RECHECK_MS = 60_000;
/** Live Codex rollouts are scanned at most this often (the session list reads every agent state). */
export const PLAN_USAGE_ROLLOUT_SCAN_MS = 60_000;

/** The statusline live drop; `codex-<agentId>.json` drops come from the Codex app-server host. */
export const CLAUDE_STATUSLINE_DROP = 'claude-statusline.json';
/** The cache file statusline.sh reads instead of polling Anthropic itself (FR-9). */
export const CLAUDE_NATIVE_CACHE_FILE = 'claude-native.json';
/** How many seconds statusline.sh may treat claude-native.json as fresh (refresh interval + margin). */
export const CLAUDE_NATIVE_TTL_FILE = 'claude-native.ttl';
/** Margin past the refresh interval: a tick (15 s) plus the request and some slack. */
export const CLAUDE_NATIVE_TTL_MARGIN_SECONDS = 60;
/** The CLIProxy pool copy of the native Codex login; merged into codex:native, never listed. */
export const CODEX_PRIMARY_POOL_FILE = 'codex-primary.json';

export const PLAN_USAGE_FIXTURE_ENV = 'OVERDECK_PLAN_USAGE_FIXTURE';

type UsageResponse = { status: number; retryAfterSec: number | null; body: unknown };

/** One live-drop file: its name, mtime and a reader for its JSON (null when unreadable). */
export interface LiveDrop {
  name: string;
  mtimeMs: number;
  read: () => Promise<unknown>;
  /** Delete the file (a stale per-agent Codex drop). Never throws. */
  remove: () => Promise<void>;
}

/** List the live drops in `dir` (missing directory → none). */
export async function listLiveDropsIn(dir: string): Promise<LiveDrop[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const drops: LiveDrop[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const { mtimeMs } = await stat(path);
      drops.push({
        name,
        mtimeMs,
        read: async () => {
          try {
            return JSON.parse(await readFile(path, 'utf8')) as unknown;
          } catch {
            return null;
          }
        },
        remove: () => rm(path, { force: true }).catch(() => undefined),
      });
    } catch {
      // Removed between readdir and stat.
    }
  }
  return drops;
}

async function writeAtomic(target: string, text: string): Promise<void> {
  const tmp = `${target}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Write the raw OAuth usage body to `<dir>/claude-native.json`, and to
 * `<dir>/claude-native.ttl` how many seconds statusline.sh may treat it as
 * fresh, both atomically. Best-effort.
 */
export async function writeClaudeNativeCache(dir: string, body: unknown, ttlSeconds: number): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    return;
  }
  await writeAtomic(join(dir, CLAUDE_NATIVE_TTL_FILE), `${Math.round(ttlSeconds)}\n`);
  await writeAtomic(join(dir, CLAUDE_NATIVE_CACHE_FILE), JSON.stringify(body));
}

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
  /** Write the raw Claude OAuth usage body to claude-native.json for statusline.sh. */
  writeClaudeCache: (body: unknown, ttlSeconds: number) => Promise<void>;
  /** Absolute path of the fixture snapshot, when fixture mode is on (D-9). */
  fixturePath: () => string | undefined;
  readFile: (path: string) => Promise<string>;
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
    if (listConversations().some((conv) => conv.status === 'active')) return true;
    const states = await listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') || name.startsWith('ext-') });
    return states.some((state) => state.status === 'running');
  },
  readLiveRollouts: async () => readNewestRolloutRateLimits(await liveCodexRolloutPaths()),
  listLiveDrops: () => listLiveDropsIn(liveDropDir()),
  writeClaudeCache: (body, ttlSeconds) => writeClaudeNativeCache(join(getOverdeckHome(), 'cache', 'plan-usage'), body, ttlSeconds),
  fixturePath: () => process.env[PLAN_USAGE_FIXTURE_ENV] || undefined,
  readFile: (path) => readFile(path, 'utf8'),
};

// ─── State ───────────────────────────────────────────────────────────────────

type UnitId = 'claude' | 'codex' | 'pool';
const UNITS: readonly UnitId[] = ['claude', 'codex', 'pool'];

interface UnitState {
  failures: number;
  nextDueAt: number;
  lastAttemptAt: number | null;
  /** The provider's Retry-After deadline (ms); not even a manual refresh polls before it. */
  retryNotBefore: number;
}

interface GoodReading {
  windows: readonly PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  breakdown: readonly PlanUsageBreakdownRow[];
  /** When this reading was taken (ms). */
  at: number;
}

/** One account's server-side record; `toAccount` turns it into the contract shape. */
interface AccountRecord {
  key: string;
  provider: 'claude' | 'codex';
  label: string;
  email: string | null;
  isNative: boolean;
  plan: string | null;
  routingRank: number | null;
  status: PlanUsageAccountStatus;
  error: string | null;
  source: PlanUsageSource | null;
  checkedAt: number | null;
  good: GoodReading | null;
  keepGoodMs: number;
  fetching: boolean;
  /** The login this reading belongs to (Codex account id or email, Claude email); null when unknown. */
  identity: string | null;
}

let deps: PlanUsageServiceDeps = defaultDeps;
let started = false;
let stopped = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let tickPromise: Promise<void> | null = null;
/** Units whose read is still running; a tick does not start them again. */
const inFlight = new Set<UnitId>();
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
/** The pool has been read upstream once since start (the boot read always happens). */
let poolReadOnce = false;
/** Live-drop mtimes already ingested, by file name: an unchanged drop is skipped. */
const seenDrops = new Map<string, number>();

const units = new Map<UnitId, UnitState>();
let claudeNative: AccountRecord = nativeRecord('claude');
let codexNative: AccountRecord = nativeRecord('codex');
/** Pool accounts by key, from the latest pool reading (with retained good readings). */
let poolAccounts = new Map<string, AccountRecord>();

function nativeRecord(provider: 'claude' | 'codex'): AccountRecord {
  return {
    key: `${provider}:native`,
    provider,
    label: provider === 'claude' ? 'Claude Code sign-in' : 'Codex sign-in',
    email: null,
    isNative: true,
    plan: null,
    routingRank: null,
    status: 'fetching',
    error: null,
    source: null,
    checkedAt: null,
    good: null,
    keepGoodMs: PLAN_USAGE_KEEP_GOOD_MS,
    fetching: false,
    identity: null,
  };
}

function resetState(): void {
  units.clear();
  inFlight.clear();
  for (const id of UNITS) units.set(id, { failures: 0, nextDueAt: 0, lastAttemptAt: null, retryNotBefore: 0 });
  claudeNative = nativeRecord('claude');
  codexNative = nativeRecord('codex');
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
  seenDrops.clear();
}
resetState();

// ─── Snapshot assembly ───────────────────────────────────────────────────────

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** Drop windows whose reset has passed (NFR-3). An unparseable reset is kept. */
function current(windows: readonly PlanUsageWindow[], nowMs: number): PlanUsageWindow[] {
  return windows.filter((window) => {
    if (window.resetsAt === null) return true;
    const at = Date.parse(window.resetsAt);
    return Number.isNaN(at) || at > nowMs;
  });
}

function toAccount(record: AccountRecord, nowMs: number): PlanUsageAccount {
  const kept = record.good !== null && (record.status !== 'error' || nowMs - record.good.at <= record.keepGoodMs)
    ? record.good
    : null;
  return {
    key: record.key,
    provider: record.provider,
    label: record.label,
    email: record.email,
    isNative: record.isNative,
    plan: record.plan,
    status: record.fetching ? 'fetching' : record.status,
    error: record.error,
    stale: kept !== null && record.status === 'error',
    source: record.source,
    checkedAt: iso(record.checkedAt),
    lastGoodAt: iso(record.good?.at ?? null),
    windows: kept ? current(kept.windows, nowMs) : [],
    credits: kept ? kept.credits : null,
    breakdown: kept ? [...kept.breakdown] : [],
    routingRank: record.routingRank,
  };
}

function planLong(provider: 'claude' | 'codex', plan: string | null): string | null {
  if (plan === null) return null;
  if (provider === 'claude') return `Claude ${plan}`;
  return plan === 'ChatGPT' ? 'ChatGPT' : `ChatGPT ${plan}`;
}

function buildSnapshot(nowMs: number): PlanUsageSnapshot {
  const config = deps.readConfig();
  const providers: PlanUsageProvider[] = PLAN_USAGE_PROVIDERS.map((info) => {
    const native = info.id === 'claude' ? claudeNative : codexNative;
    const pool = [...poolAccounts.values()]
      .filter((record) => record.provider === info.id)
      .sort((a, b) => (a.routingRank ?? Number.MAX_SAFE_INTEGER) - (b.routingRank ?? Number.MAX_SAFE_INTEGER)
        || a.key.localeCompare(b.key));
    const records = [native, ...pool];
    const active = native.status !== 'not_configured' ? native : pool[0] ?? null;
    const plan = active?.plan ?? null;
    return {
      id: info.id,
      name: info.name,
      plan,
      planLong: planLong(info.id, plan),
      manageUsageUrl: info.manageUsageUrl,
      activeAccountKey: active?.key ?? null,
      accounts: records.map((record) => toAccount(record, nowMs)),
    };
  });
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

/**
 * Email-shaped text. The local part stops at a hyphen because CLIProxy names
 * its own logins `<provider>-<id>-<email>.json`, and the id must survive so
 * accounts stay distinct.
 */
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*?\.[A-Za-z]{2,}(?=\.json$|$|[^A-Za-z0-9.-])/g;

function maskEmails(text: string): string {
  return text.replace(EMAIL_IN_TEXT, '•••');
}

/**
 * A copy for HTTP and MCP with no account email in it (D-16): `email` is
 * null, and email-shaped text in pool-account keys and labels (taken from
 * CLIProxy auth file names) is masked, `activeAccountKey` with the same rule.
 */
export function redactSnapshotEmails(snapshot: PlanUsageSnapshot): PlanUsageSnapshot {
  return {
    ...snapshot,
    providers: snapshot.providers.map((provider) => ({
      ...provider,
      activeAccountKey: provider.activeAccountKey === null ? null : maskEmails(provider.activeAccountKey),
      accounts: provider.accounts.map((account) => ({
        ...account,
        key: maskEmails(account.key),
        label: maskEmails(account.label),
        email: null,
      })),
    })),
  };
}

// ─── Upstream reads ──────────────────────────────────────────────────────────

class RequestTimeoutError extends Error {}

/** Run `fn` with an abort after `timeoutMs` (10 s by default; AbortController + setTimeout, so fake timers drive it). */
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs = PLAN_USAGE_REQUEST_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      controller.abort();
      reject(new RequestTimeoutError('request timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(handle);
  }
}

type UnitOutcome = { ok: true } | { ok: false; retryAfterSec: number | null };

const PROVIDER_NAME = { claude: 'Anthropic', codex: 'OpenAI' } as const;
const SIGN_IN_APP = { claude: 'Claude Code', codex: 'Codex' } as const;

/** A login that is gone or cannot report usage: forget its reading so nothing old is served. */
function setNoUsage(record: AccountRecord, status: 'not_configured' | 'unavailable', error: string | null): void {
  record.status = status;
  record.error = error;
  record.good = null;
  record.checkedAt = null;
  record.source = null;
  if (status === 'not_configured') {
    record.email = null;
    record.plan = null;
    record.identity = null;
  }
}

/**
 * A native login that switched to another account must not keep showing the
 * old account's reading (retained for up to 24 h after a failure): forget it.
 */
function noteIdentity(record: AccountRecord, identity: string | null): void {
  if (identity !== null && record.identity !== null && identity !== record.identity) {
    record.good = null;
    record.checkedAt = null;
    record.source = null;
    record.status = 'fetching';
    record.error = null;
  }
  if (identity !== null) record.identity = identity;
}

/** Mark a native account failed with a fixed message; 429 keeps the last good reading for 24 h. */
function failAccount(record: AccountRecord, error: string, status = 0): void {
  record.status = 'error';
  record.error = error;
  record.keepGoodMs = status === 429 ? PLAN_USAGE_KEEP_GOOD_AFTER_429_MS : PLAN_USAGE_KEEP_GOOD_MS;
}

function httpError(provider: 'claude' | 'codex', status: number): string {
  if (status === 401 || status === 403) return `Sign-in expired — open ${SIGN_IN_APP[provider]} to refresh it`;
  if (status === 429) return `Rate limited by ${PROVIDER_NAME[provider]}`;
  return `HTTP ${status} from provider`;
}

function requestError(err: unknown): string {
  return err instanceof RequestTimeoutError || (err instanceof Error && err.name === 'AbortError')
    ? 'request timed out'
    : 'request failed';
}

/** Turn an upstream response into an outcome, updating `record` (read is the provider's parsed reading). */
function applyResponse(
  record: AccountRecord,
  response: UsageResponse,
  parse: (body: unknown) => { windows: PlanUsageWindow[]; credits: PlanUsageCredits | null; breakdown?: PlanUsageBreakdownRow[] } | null,
  nowMs: number,
): UnitOutcome {
  if (response.status < 200 || response.status > 299) {
    failAccount(record, httpError(record.provider, response.status), response.status);
    return { ok: false, retryAfterSec: response.retryAfterSec };
  }
  const reading = parse(response.body);
  if (!reading) {
    failAccount(record, 'unreadable usage response');
    return { ok: false, retryAfterSec: null };
  }
  record.status = 'ok';
  record.error = null;
  record.source = 'oauth';
  record.checkedAt = nowMs;
  record.good = { windows: reading.windows, credits: reading.credits, breakdown: reading.breakdown ?? [], at: nowMs };
  return { ok: true };
}

async function pollClaude(): Promise<UnitOutcome> {
  const record = claudeNative;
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
    const outcome = applyResponse(record, response, (body) => parseClaudeOAuthUsage(body, nowMs), nowMs);
    if (outcome.ok) {
      await deps.writeClaudeCache(response.body, deps.readConfig().refreshMinutes * 60 + CLAUDE_NATIVE_TTL_MARGIN_SECONDS);
    }
    return outcome;
  } catch (err) {
    failAccount(record, requestError(err));
    return { ok: false, retryAfterSec: null };
  }
}

async function pollCodex(): Promise<UnitOutcome> {
  const record = codexNative;
  const token = await deps.readCodexToken();
  if (!token) {
    setNoUsage(record, 'not_configured', null);
    return { ok: true };
  }
  if (token.mode === 'api-key') {
    setNoUsage(record, 'unavailable', 'API-key login has no plan usage');
    return { ok: true };
  }
  noteIdentity(record, token.accountId ?? token.email?.toLowerCase() ?? null);
  record.email = token.email;
  try {
    const response = await withTimeout((signal) => deps.fetchCodex(token.accessToken, token.accountId, signal));
    let plan = null as string | null;
    const outcome = applyResponse(record, response, (body) => {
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

/** 1-based order by descending priority among a provider's enabled accounts; null without a priority. */
function routingRanks(accounts: readonly PoolAccount[]): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const provider of ['claude', 'codex']) {
    const ranked = accounts
      .filter((account) => account.provider === provider && !account.disabled && account.priority !== null)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    ranked.forEach((account, index) => ranks.set(account.name, index + 1));
  }
  return ranks;
}

function poolRecord(account: PoolAccount, rank: number | null, checkedAt: number, prev: AccountRecord | undefined): AccountRecord {
  const provider = account.provider as 'claude' | 'codex';
  const record: AccountRecord = {
    key: `${provider}:pool:${account.name}`,
    provider,
    label: account.name.replace(/\.json$/, ''),
    email: account.email,
    isNative: false,
    plan: provider === 'codex' ? codexPlanLabel(account.plan).plan : account.plan,
    routingRank: rank,
    status: 'ok',
    error: null,
    source: 'pool',
    checkedAt: prev?.checkedAt ?? null,
    good: prev?.good ?? null,
    keepGoodMs: PLAN_USAGE_KEEP_GOOD_MS,
    fetching: false,
    identity: null,
  };
  if (account.disabled) {
    record.status = 'unavailable';
    record.error = 'Disabled in CLIProxy';
  } else if (account.error !== null) {
    failAccount(record, account.error, account.error.startsWith('HTTP 429') ? 429 : 0);
  } else if (account.usage) {
    record.checkedAt = checkedAt;
    record.good = { ...account.usage, at: checkedAt };
  }
  return record;
}

/** A ranked provider has 2+ enabled accounts, so reset-first routing needs fresh usage. */
function routingNeedsUsage(accounts: readonly PoolAccount[]): boolean {
  return ['claude', 'codex'].some((provider) =>
    accounts.filter((account) => account.provider === provider && !account.disabled).length >= 2);
}

/**
 * Pool accounts that are the native login again: CLIProxy's copy of the
 * Codex login (codex-primary.json), or an account with the native login's
 * email. Their usage is not read upstream a second time.
 */
async function duplicateOfNative(): Promise<(account: PoolAccount) => boolean> {
  const claudeEmail = (claudeNative.email ?? (await deps.readClaudeEmail().catch(() => null)))?.toLowerCase() ?? null;
  const codexToken = codexNative.email === null ? await deps.readCodexToken().catch(() => null) : null;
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
  const { windows, credits, breakdown } = native.good;
  return {
    ...account,
    ...toPoolWindows(windows, false),
    usage: { windows: [...windows], credits, breakdown: [...breakdown] },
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
    snapshot = await withTimeout(() => deps.readPool({ skipUsage: isDuplicate }), PLAN_USAGE_POOL_TIMEOUT_MS);
    poolReadOnce = true;
  } catch (err) {
    for (const record of poolAccounts.values()) failAccount(record, requestError(err));
    return { ok: false, retryAfterSec: null };
  }
  snapshot = { ...snapshot, accounts: snapshot.accounts.map((account) => (isDuplicate(account) ? fromNative(account) : account)) };
  if (snapshot.managementAvailable) snapshot = await deps.applyPoolRouting(snapshot);
  deps.setPoolSnapshot(snapshot);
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

const POLLERS: Record<UnitId, () => Promise<UnitOutcome>> = { claude: pollClaude, codex: pollCodex, pool: pollPool };

function unitRecords(id: UnitId): AccountRecord[] {
  if (id === 'claude') return [claudeNative];
  if (id === 'codex') return [codexNative];
  return [...poolAccounts.values()];
}

/** Poll one unit, schedule its next attempt (backoff on failure), then publish. */
async function runUnit(id: UnitId): Promise<void> {
  const state = units.get(id)!;
  state.lastAttemptAt = deps.now();
  let outcome: UnitOutcome;
  try {
    outcome = await POLLERS[id]();
  } catch {
    outcome = { ok: false, retryAfterSec: null };
  }
  const nowMs = deps.now();
  if (outcome.ok) {
    state.failures = 0;
    state.nextDueAt = nowMs + deps.readConfig().refreshMinutes * 60_000;
  } else {
    state.failures += 1;
    const backoff = Math.min(PLAN_USAGE_BACKOFF_BASE_MS * 2 ** (state.failures - 1), PLAN_USAGE_BACKOFF_MAX_MS);
    state.retryNotBefore = nowMs + (outcome.retryAfterSec ?? 0) * 1000;
    state.nextDueAt = nowMs + Math.max(backoff, (outcome.retryAfterSec ?? 0) * 1000);
  }
  for (const record of unitRecords(id)) record.fetching = false;
  if (!stopped) publish();
}

// ─── Local sources: cache file, live drops, rollouts ──────────────────────────

function resetMs(window: PlanUsageWindow): number | null {
  if (window.resetsAt === null) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isNaN(at) ? null : at;
}

/** D-19: does `next` change any window in `prev`? Reset times compare as instants, not strings. */
function windowsChanged(prev: readonly PlanUsageWindow[], next: readonly PlanUsageWindow[]): boolean {
  return next.some((window) => {
    const before = prev.find((entry) => entry.id === window.id);
    return !before || before.usedPercent !== window.usedPercent || resetMs(before) !== resetMs(window);
  });
}

/**
 * Merge a live reading into a native account. Windows in `windows` replace
 * the same ids and every other window is kept. `checkedAt` advances (so the
 * snapshot changes) only when a window changed (D-19).
 */
function mergeLive(
  record: AccountRecord,
  windows: readonly PlanUsageWindow[],
  credits: PlanUsageCredits | null,
  source: PlanUsageSource,
  observedAt: number,
): void {
  const prev = record.good?.windows ?? [];
  if (record.good !== null && !windowsChanged(prev, windows)) return;
  const byId = new Map(prev.map((window) => [window.id, window] as const));
  for (const window of windows) byId.set(window.id, window);
  record.good = {
    windows: [...byId.values()],
    credits: credits ?? record.good?.credits ?? null,
    breakdown: record.good?.breakdown ?? [],
    at: observedAt,
  };
  record.status = 'ok';
  record.error = null;
  record.source = source;
  record.checkedAt = observedAt;
}

function codexReadingOf(record: AccountRecord): CodexUsageReading | null {
  if (record.good === null) return null;
  return { windows: [...record.good.windows], credits: record.good.credits, plan: record.plan, limitReached: false };
}

/** A Codex live reading counts only for a native OAuth login (agents share its auth.json). */
function codexAcceptsLive(): boolean {
  return codexNative.status !== 'not_configured' && codexNative.status !== 'unavailable';
}

function mergeCodexLive(reading: CodexUsageReading, source: PlanUsageSource, observedAt: number): void {
  const merged = mergeCodexReading(codexReadingOf(codexNative), reading);
  if (merged.plan !== null) codexNative.plan = merged.plan;
  mergeLive(codexNative, merged.windows, merged.credits, source, observedAt);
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
  if (statusline) {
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
  if (codex) {
    seenDrops.set(codex.name, codex.mtimeMs);
    const reading = parseCodexRateLimitSnapshot(await codex.read());
    if (reading && codexAcceptsLive() && codex.mtimeMs > (codexNative.checkedAt ?? Number.NEGATIVE_INFINITY)) {
      mergeCodexLive(reading, 'app-server', codex.mtimeMs);
    }
  }
}

/** Merge the newest live-rollout rate limits into codex:native, at most once a minute. */
async function ingestRollouts(nowMs: number): Promise<void> {
  if (nowMs - lastRolloutScanAt < PLAN_USAGE_ROLLOUT_SCAN_MS) return;
  lastRolloutScanAt = nowMs;
  if (!codexAcceptsLive()) return;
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

async function tickOnce(): Promise<void> {
  const nowMs = deps.now();
  await ingestLiveDrops(nowMs);
  await ingestRollouts(nowMs);
  const due = UNITS.filter((id) => units.get(id)!.nextDueAt <= nowMs && !inFlight.has(id));
  // The idle check reads every agent state, so it runs only when a unit is due.
  const idle = due.length > 0 && firstTickDone ? await isIdle(nowMs) : false;
  firstTickDone = true;
  if (!idle) {
    const runs = due.map((id) => {
      inFlight.add(id);
      return { id, done: runUnit(id).finally(() => inFlight.delete(id)) };
    });
    // The pool read can take many requests; it settles (and publishes) on its
    // own, so a slow CLIProxy never holds up the next tick or the native reads.
    await Promise.all(runs.filter((run) => run.id !== 'pool').map((run) => run.done));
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
 * polled again.
 */
export async function refreshPlanUsage({ manual }: { manual: boolean }): Promise<PlanUsageSnapshot | null> {
  notePlanUsageInterest();
  if (fixtureMode) {
    const path = deps.fixturePath();
    return path ? publishFixture(path) : published;
  }
  if (!started) return published;
  if (manual) {
    const nowMs = deps.now();
    for (const id of UNITS) {
      const state = units.get(id)!;
      if (state.lastAttemptAt !== null && nowMs - state.lastAttemptAt < PLAN_USAGE_MANUAL_MIN_MS) continue;
      if (nowMs < state.retryNotBefore) continue;
      state.nextDueAt = nowMs;
      for (const record of unitRecords(id)) {
        if (record.status !== 'not_configured') record.fetching = true;
      }
    }
    publish();
  }
  await runTick();
  return published;
}

/**
 * Start the service: emit the initial snapshot (natives `fetching`, or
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
      deps.readClaudeToken().catch(() => null),
      deps.readCodexToken().catch(() => null),
    ]);
    if (!claudeToken) claudeNative.status = 'not_configured';
    if (!codexToken) codexNative.status = 'not_configured';
    if (stopped) return;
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
