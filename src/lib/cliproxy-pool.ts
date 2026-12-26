/**
 * cliproxy-pool.ts
 *
 * Reads the CLIProxy account pool through CLIProxy's localhost management API
 * (PAN-5278). `listPoolAccounts()` lists the auth files (`GET auth-files`).
 * `readPool()` also reads each enabled `codex` and `claude` account's usage
 * windows: CLIProxy's `POST api-call` sends the provider's usage request with
 * the account's own token, which CLIProxy substitutes for `$TOKEN$`.
 * `setAccountPriority()` sets one account's routing priority with
 * `PATCH auth-files/fields` (verified to persist on CLIProxy 8.0.71; see the
 * PAN-5278 PRD "Checkpoint result").
 *
 * No-secrets rule: nothing this module returns, throws or logs contains the
 * management key, an account token, or upstream response text. Errors are
 * short fixed strings such as `HTTP 429 from provider`.
 *
 * Every request has a 15-second timeout (AbortController + setTimeout, so
 * Vitest fake timers drive it). A failed usage read marks only that account.
 *
 * PAN-6055 (D-8): `readPool({ baseUrl, managementKey, readGrok })` reads an
 * external CLIProxy hub instead, read-only: the given key is used (the local
 * key is never read), every request refuses redirects (a redirect would
 * bypass the source URL rule), Grok/xAI accounts are read through the Grok
 * billing request, and a refused list says whether the key was rejected.
 *
 * Imports `./cliproxy.js`, the per-provider usage parsers in
 * `./plan-usage/claude.js` and `./plan-usage/codex.js` (PAN-6054: one parser
 * per provider, shared with the native readers), contract types and built-ins.
 */

import type { PlanUsageBreakdownRow, PlanUsageCredits, PlanUsageResetCredits, PlanUsageWindow } from '@overdeck/contracts';
import { CLIPROXY_BASE_URL, CliproxyError, readManagementKey } from './cliproxy.js';
import { CLAUDE_OAUTH_USAGE_URL, CLAUDE_USAGE_USER_AGENT, parseClaudeOAuthUsage, parseRetryAfter } from './plan-usage/claude.js';
import { CODEX_WHAM_USAGE_URL, parseCodexWhamUsage } from './plan-usage/codex.js';
import { GROK_BILLING_URL, parseGrokBilling } from './plan-usage/grok.js';
import { networkFetch } from './network/outbound.js';

export type PoolProvider = 'codex' | 'claude' | string;

export interface PoolWindow {
  /** 'weekly' | '5-hour' | 'primary' | 'secondary' — label for display. */
  label: string;
  usedPercent: number;
  /** ISO time, or null when the provider gave none. */
  resetsAt: string | null;
  windowSeconds: number | null;
}

export interface PoolAccount {
  /** Auth file name, used for PATCH. */
  name: string;
  authIndex: string;
  provider: PoolProvider;
  email: string | null;
  plan: string | null;
  disabled: boolean;
  priority: number | null;
  windows: PoolWindow[];
  weeklyResetsAt: string | null;
  exhausted: boolean;
  /** PAN-6054: the full plan-usage reading behind `windows`; null until usage is read. */
  usage: PoolUsage | null;
  /** Short reason when usage could not be read; never contains upstream body text. */
  error: string | null;
  /** False for providers whose usage is not read (gemini, …) and for disabled accounts. */
  usageRead: boolean;
}

export interface PoolUsage {
  windows: PlanUsageWindow[];
  credits: PlanUsageCredits | null;
  breakdown: PlanUsageBreakdownRow[];
  /** PAN-6058: Claude's banked reset credits (cedar_ember); null for Codex wham readings. */
  resetCredits: PlanUsageResetCredits | null;
}

export interface PoolSnapshot {
  checkedAt: string;
  managementAvailable: boolean;
  accounts: PoolAccount[];
  /** Hub reads only (PAN-6055): why the management API was unavailable. */
  managementError?: 'rejected' | 'unreachable';
}

export interface PoolAccountList {
  managementAvailable: boolean;
  accounts: PoolAccount[];
}

export const POOL_REQUEST_TIMEOUT_MS = 15_000;
const USAGE_READ_CONCURRENCY = 4;

// ─── Per-account and per-target throttling (PAN-6606) ───────────────────────
// Process-local, in-memory only: no persistence, no cross-process locking.
// A 429 on a usage read holds just that account; a 429 on the account
// listing (`GET auth-files`) holds that management target's listings.

const POOL_THROTTLE_BASE_MS = 30_000;
const POOL_THROTTLE_MAX_MS = 900_000;

interface PoolBackoff {
  failures: number;
  retryNotBefore: number;
  /** Set for account throttles only: the fixed error to re-show during cooldown. */
  error?: string;
}

/** Account key: baseUrl + provider + name + authIndex — collision-safe, never a credential. */
const accountThrottles = new Map<string, PoolBackoff>();
/** Listing key: baseUrl only — shared by every account at that management target. */
const listingThrottles = new Map<string, PoolBackoff>();

/** Strips trailing slashes so the default local URL and an explicit equivalent share a key. */
function normalizeBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? CLIPROXY_BASE_URL).replace(/\/+$/, '');
}

function accountThrottleKey(baseUrl: string | undefined, provider: string, name: string, authIndex: string): string {
  return `${normalizeBaseUrl(baseUrl)}\u0000${provider}\u0000${name}\u0000${authIndex}`;
}

function recordPoolBackoff(map: Map<string, PoolBackoff>, key: string, retryAfterMs: number, nowMs: number, error?: string): void {
  const prior = map.get(key);
  const failures = (prior?.failures ?? 0) + 1;
  const backoff = Math.min(POOL_THROTTLE_BASE_MS * 2 ** (failures - 1), POOL_THROTTLE_MAX_MS);
  map.set(key, { failures, retryNotBefore: nowMs + Math.max(backoff, retryAfterMs), error });
}

/** `Retry-After` in ms, from a header value already extracted case-insensitively; 0 when absent/invalid. */
function retryAfterMsFrom(value: string | null): number {
  const seconds = parseRetryAfter(value, Date.now());
  return seconds === null ? 0 : seconds * 1000;
}

/** Case-insensitive lookup into an upstream envelope's header map; accepts a scalar or its first string entry. */
function envelopeHeaderValue(header: unknown, name: string): string | null {
  if (!isRecord(header)) return null;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(header)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      const first = value.find((entry) => typeof entry === 'string');
      return typeof first === 'string' ? first : null;
    }
    return null;
  }
  return null;
}

/** Drop throttle entries for accounts no longer listed (removed) or now disabled at `baseUrl`. */
function pruneAccountThrottles(baseUrl: string | undefined, listed: readonly ListedAccount[]): void {
  const base = normalizeBaseUrl(baseUrl);
  const prefix = `${base}\u0000`;
  const present = new Set(
    listed.filter((entry) => !entry.account.disabled)
      .map((entry) => `${entry.account.provider}\u0000${entry.account.name}\u0000${entry.account.authIndex}`),
  );
  for (const key of accountThrottles.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (!present.has(key.slice(prefix.length))) accountThrottles.delete(key);
  }
}

/** Test seam: clear both throttle maps so fixtures in different test files never share a cooldown. */
export function resetPoolUsageBackoffForTests(): void {
  accountThrottles.clear();
  listingThrottles.clear();
}

/** Where and how one pool read talks to a management API: the local CLIProxy, or a hub (PAN-6055). */
interface ManagementTarget {
  baseUrl: string;
  /** Hubs refuse redirects, so a redirect cannot carry the key elsewhere. */
  hub: boolean;
  /** Aborts every request of this read (the hub unit's read cap). */
  signal?: AbortSignal;
}

function managementUrl(path: string, baseUrl: string = CLIPROXY_BASE_URL): string {
  return `${baseUrl}/v0/management/${path}`;
}

/**
 * fetch with a 15-second abort, also aborted by `outer` (a hub read's cap).
 * Resolves null on a network error, a refused redirect, a timeout or an abort.
 */
async function fetchWithTimeout(url: string, init: RequestInit, outer?: AbortSignal, hub = false): Promise<Response | null> {
  if (outer?.aborted) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POOL_REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  try {
    const request = { ...init, signal: controller.signal };
    // The local CLIProxy is on this machine; a hub is a host like any other (PAN-7396). Its api-call is a POST that reads.
    return await (hub ? networkFetch(url, request, { write: false }) : fetch(url, request));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** An auth-files row plus the fields only the usage request needs. */
interface ListedAccount {
  account: PoolAccount;
  chatgptAccountId: string | null;
}

function decodeAuthFile(row: unknown): ListedAccount | null {
  if (!isRecord(row)) return null;
  const name = stringOrNull(row.name) ?? stringOrNull(row.id);
  const authIndex = stringOrNull(row.auth_index);
  const provider = stringOrNull(row.provider) ?? stringOrNull(row.type);
  if (!name || !authIndex || !provider) return null;

  // Both 7.x and 8.0.71 rows carry `id_token` { chatgpt_account_id, plan_type }
  // when the account's token has those claims; either may be missing.
  const idToken = isRecord(row.id_token) ? row.id_token : {};
  const plan = stringOrNull(idToken.plan_type) ?? stringOrNull(idToken.chatgpt_plan_type);
  return {
    account: {
      name,
      authIndex,
      provider,
      email: stringOrNull(row.email),
      plan,
      disabled: row.disabled === true,
      priority: Number.isInteger(row.priority) ? row.priority as number : null,
      windows: [],
      weeklyResetsAt: null,
      exhausted: false,
      usage: null,
      error: null,
      usageRead: false,
    },
    chatgptAccountId: stringOrNull(idToken.chatgpt_account_id) ?? stringOrNull(row.account_id),
  };
}

async function listAccounts(
  managementKey: string,
  target?: ManagementTarget,
  onRefused?: (status: number | null) => void,
): Promise<ListedAccount[] | null> {
  const listingKey = normalizeBaseUrl(target?.baseUrl);
  const listingThrottle = listingThrottles.get(listingKey);
  if (listingThrottle && Date.now() < listingThrottle.retryNotBefore) {
    onRefused?.(429);
    return null;
  }
  const response = await fetchWithTimeout(managementUrl('auth-files', target?.baseUrl), {
    method: 'GET',
    headers: { Authorization: `Bearer ${managementKey}` },
    ...(target?.hub ? { redirect: 'error' as const } : {}),
  }, target?.signal, target?.hub);
  if (!response) {
    onRefused?.(null);
    return null;
  }
  if (response.status === 429) {
    recordPoolBackoff(listingThrottles, listingKey, retryAfterMsFrom(response.headers.get('retry-after')), Date.now());
  } else {
    listingThrottles.delete(listingKey);
  }
  if (!response.ok) {
    onRefused?.(response.status);
    return null;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!isRecord(body) || !Array.isArray(body.files)) return null;
  return body.files
    .map(decodeAuthFile)
    .filter((entry): entry is ListedAccount => entry !== null);
}

function isGrokProvider(provider: string): boolean {
  return provider === 'xai' || provider === 'grok';
}

function usageReadable(account: PoolAccount, readGrok = false): boolean {
  if (account.disabled) return false;
  return account.provider === 'codex' || account.provider === 'claude' || (readGrok && isGrokProvider(account.provider));
}

/**
 * List the pool's accounts from the local management API only (no upstream
 * usage reads). `managementAvailable` is false when the key is missing or the
 * management API does not answer.
 */
export async function listPoolAccounts(): Promise<PoolAccountList> {
  const managementKey = await readManagementKey();
  if (!managementKey) return { managementAvailable: false, accounts: [] };
  const listed = await listAccounts(managementKey);
  if (!listed) return { managementAvailable: false, accounts: [] };
  pruneAccountThrottles(undefined, listed);
  return { managementAvailable: true, accounts: listed.map((entry) => entry.account) };
}

function usageRequest(entry: ListedAccount): { url: string; header: Record<string, string> } {
  if (entry.account.provider === 'codex') {
    const header: Record<string, string> = {
      Authorization: 'Bearer $TOKEN$',
      'OpenAI-Beta': 'codex-1',
      Originator: 'Codex Desktop',
    };
    if (entry.chatgptAccountId) header['Chatgpt-Account-Id'] = entry.chatgptAccountId;
    return { url: CODEX_WHAM_USAGE_URL, header };
  }
  if (isGrokProvider(entry.account.provider)) {
    return { url: GROK_BILLING_URL, header: { Authorization: 'Bearer $TOKEN$' } };
  }
  return {
    url: CLAUDE_OAUTH_USAGE_URL,
    header: {
      Authorization: 'Bearer $TOKEN$',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': CLAUDE_USAGE_USER_AGENT,
    },
  };
}

/** Window kinds whose exhaustion blocks the whole account; a full model-scoped window does not. */
const ACCOUNT_WIDE_KINDS: ReadonlySet<PlanUsageWindow['kind']> = new Set(['session', 'weekly', 'monthly']);

/**
 * Adapt a plan-usage reading to the pool's display windows, so routing and
 * the CLIProxy accounts panel keep working unchanged. `weeklyResetsAt` is the
 * weekly window's reset, else the longest window's. `exhausted` counts only
 * account-wide windows plus `accountLimitReached` (the provider's own flag).
 */
export function toPoolWindows(
  windows: readonly PlanUsageWindow[],
  accountLimitReached: boolean,
): { windows: PoolWindow[]; weeklyResetsAt: string | null; exhausted: boolean } {
  const pool = windows.map((window): PoolWindow => ({
    label: window.kind === 'session' ? '5-hour' : window.kind === 'weekly' ? 'weekly' : window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    windowSeconds: window.windowMinutes === null ? null : window.windowMinutes * 60,
  }));
  let longest: PlanUsageWindow | null = null;
  for (const window of windows) {
    if (window.windowMinutes === null) continue;
    if (!longest || window.windowMinutes > (longest.windowMinutes ?? 0)) longest = window;
  }
  const weekly = windows.find((window) => window.kind === 'weekly') ?? longest;
  return {
    windows: pool,
    weeklyResetsAt: weekly?.resetsAt ?? null,
    exhausted: accountLimitReached || windows.some((window) =>
      ACCOUNT_WIDE_KINDS.has(window.kind) && (window.limitReached || window.usedPercent >= 100)),
  };
}

/** A Grok billing body as a usage reading (no credits, breakdown or provider limit flag). */
function grokReading(body: unknown) {
  const reading = parseGrokBilling(body);
  return reading ? { windows: reading.windows, credits: null, limitReached: false } : null;
}

async function readUsageOnce(managementKey: string, entry: ListedAccount, target?: ManagementTarget): Promise<PoolAccount> {
  const account: PoolAccount = { ...entry.account, usageRead: true };
  const key = accountThrottleKey(target?.baseUrl, entry.account.provider, entry.account.name, entry.account.authIndex);
  const { url, header } = usageRequest(entry);
  const response = await fetchWithTimeout(managementUrl('api-call', target?.baseUrl), {
    method: 'POST',
    headers: { Authorization: `Bearer ${managementKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_index: entry.account.authIndex, method: 'GET', url, header }),
    ...(target?.hub ? { redirect: 'error' as const } : {}),
  }, target?.signal, target?.hub);
  if (!response) {
    accountThrottles.delete(key); // Timeout/network error: not a 429, end any consecutive-429 series.
    return { ...account, error: 'usage request failed or timed out' };
  }
  if (!response.ok) {
    if (response.status === 429) {
      recordPoolBackoff(accountThrottles, key, retryAfterMsFrom(response.headers.get('retry-after')), Date.now(), 'HTTP 429 from management API');
    } else {
      accountThrottles.delete(key);
    }
    return { ...account, error: `HTTP ${response.status} from management API` };
  }

  let envelope: unknown;
  try {
    envelope = await response.json();
  } catch {
    accountThrottles.delete(key);
    return { ...account, error: 'unreadable usage response' };
  }
  if (!isRecord(envelope)) {
    accountThrottles.delete(key);
    return { ...account, error: 'unreadable usage response' };
  }
  const statusCode = numberOrNull(envelope.status_code);
  if (statusCode === null) {
    accountThrottles.delete(key);
    return { ...account, error: 'unreadable usage response' };
  }
  if (statusCode === 429) {
    // Keep the management 429 branch before response.json() above: its body can be absent or untrusted.
    recordPoolBackoff(accountThrottles, key, retryAfterMsFrom(envelopeHeaderValue(envelope.header, 'retry-after')), Date.now(), 'HTTP 429 from provider');
  }
  if (statusCode < 200 || statusCode > 299) {
    if (statusCode !== 429) accountThrottles.delete(key);
    return { ...account, error: `HTTP ${statusCode} from provider` };
  }

  let body: unknown;
  try {
    body = typeof envelope.body === 'string' ? JSON.parse(envelope.body) : envelope.body;
  } catch {
    accountThrottles.delete(key);
    return { ...account, error: 'unreadable usage response' };
  }
  const reading = account.provider === 'codex'
    ? parseCodexWhamUsage(body)
    : isGrokProvider(account.provider)
      ? grokReading(body)
      : parseClaudeOAuthUsage(body, Date.now());
  if (!reading) {
    accountThrottles.delete(key);
    return { ...account, error: 'unreadable usage response' };
  }
  accountThrottles.delete(key);
  const breakdown = 'breakdown' in reading ? reading.breakdown : [];
  // Codex keeps the raw plan_type the panel already shows; Claude rows carry no plan.
  const plan = account.provider === 'codex' && isRecord(body) ? stringOrNull(body.plan_type) ?? account.plan : account.plan;
  return {
    ...account,
    // Codex's limitReached carries the wham limit_reached/allowed flag; Claude's is derived from windows only.
    ...toPoolWindows(reading.windows, account.provider === 'codex' && reading.limitReached),
    usage: { windows: reading.windows, credits: reading.credits, breakdown, resetCredits: 'resetCredits' in reading ? reading.resetCredits ?? null : null },
    plan,
  };
}

/**
 * Guard in front of `readUsageOnce`: while this account's key (target + provider
 * + name + authIndex) is in cooldown from a prior 429, return a deferred
 * account with no request at all, carrying the same fixed error that started
 * the cooldown. Each caller still uses its own management key, signal and
 * redirect policy when the request does go out (no cross-call single-flight,
 * PAN-6606 critique response).
 */
async function readUsage(managementKey: string, entry: ListedAccount, target?: ManagementTarget): Promise<PoolAccount> {
  const key = accountThrottleKey(target?.baseUrl, entry.account.provider, entry.account.name, entry.account.authIndex);
  const throttle = accountThrottles.get(key);
  if (throttle && Date.now() < throttle.retryNotBefore) {
    return { ...entry.account, usageRead: true, usage: null, windows: [], error: throttle.error ?? null };
  }
  return readUsageOnce(managementKey, entry, target);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

/**
 * Read the whole pool: every account, plus usage windows for enabled `codex`
 * and `claude` accounts (at most 4 usage reads at once).
 */
export interface ReadPoolOptions {
  /** PAN-6054: accounts whose usage is not read upstream (they duplicate a login read elsewhere). */
  skipUsage?: (account: PoolAccount) => boolean;
  /** PAN-6055: an external hub's base URL; its requests refuse redirects. */
  baseUrl?: string;
  /** PAN-6055: the hub's management key; when given, the local key is not read. */
  managementKey?: string;
  /** PAN-6055: also read Grok/xAI accounts (hubs only). */
  readGrok?: boolean;
  /** PAN-6055: aborts every request of a hub read (with `baseUrl` only). */
  signal?: AbortSignal;
}

export async function readPool(options: ReadPoolOptions = {}): Promise<PoolSnapshot> {
  const checkedAt = new Date().toISOString();
  const managementKey = options.managementKey ?? await readManagementKey();
  if (!managementKey) return { checkedAt, managementAvailable: false, accounts: [] };
  const target: ManagementTarget | undefined = options.baseUrl === undefined
    ? undefined
    : { baseUrl: options.baseUrl, hub: true, ...(options.signal ? { signal: options.signal } : {}) };
  let refusedStatus: number | null = null;
  const listed = await listAccounts(managementKey, target, (status) => { refusedStatus = status; });
  if (!listed) {
    if (!target) return { checkedAt, managementAvailable: false, accounts: [] };
    const rejected = refusedStatus === 401 || refusedStatus === 403;
    return { checkedAt, managementAvailable: false, accounts: [], managementError: rejected ? 'rejected' : 'unreachable' };
  }
  pruneAccountThrottles(target?.baseUrl, listed);

  const accounts = await mapWithConcurrency(listed, USAGE_READ_CONCURRENCY, (entry) =>
    usageReadable(entry.account, options.readGrok === true) && !options.skipUsage?.(entry.account)
      ? readUsage(managementKey, entry, target)
      : Promise.resolve(entry.account),
  );
  return { checkedAt, managementAvailable: true, accounts };
}

/** Set one account's routing priority. Throws CliproxyError on any failure. */
export async function setAccountPriority(name: string, priority: number): Promise<void> {
  const managementKey = await readManagementKey();
  if (!managementKey) {
    throw new CliproxyError({
      operation: 'set-priority',
      message: 'CLIProxy management key is not configured',
    });
  }
  const response = await fetchWithTimeout(managementUrl('auth-files/fields'), {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${managementKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, priority }),
  });
  if (!response) {
    throw new CliproxyError({
      operation: 'set-priority',
      message: `setting priority on ${name} failed or timed out`,
    });
  }
  if (!response.ok) {
    throw new CliproxyError({
      operation: 'set-priority',
      message: `setting priority on ${name} returned HTTP ${response.status}`,
    });
  }
}
