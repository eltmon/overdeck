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
import { CLAUDE_OAUTH_USAGE_URL, CLAUDE_USAGE_USER_AGENT, parseClaudeOAuthUsage } from './plan-usage/claude.js';
import { CODEX_WHAM_USAGE_URL, parseCodexWhamUsage } from './plan-usage/codex.js';
import { GROK_BILLING_URL, parseGrokBilling } from './plan-usage/grok.js';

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
async function fetchWithTimeout(url: string, init: RequestInit, outer?: AbortSignal): Promise<Response | null> {
  if (outer?.aborted) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POOL_REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { ...init, signal: controller.signal });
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
  const response = await fetchWithTimeout(managementUrl('auth-files', target?.baseUrl), {
    method: 'GET',
    headers: { Authorization: `Bearer ${managementKey}` },
    ...(target?.hub ? { redirect: 'error' as const } : {}),
  }, target?.signal);
  if (!response || !response.ok) {
    onRefused?.(response ? response.status : null);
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

async function readUsage(managementKey: string, entry: ListedAccount, target?: ManagementTarget): Promise<PoolAccount> {
  const account: PoolAccount = { ...entry.account, usageRead: true };
  const { url, header } = usageRequest(entry);
  const response = await fetchWithTimeout(managementUrl('api-call', target?.baseUrl), {
    method: 'POST',
    headers: { Authorization: `Bearer ${managementKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_index: entry.account.authIndex, method: 'GET', url, header }),
    ...(target?.hub ? { redirect: 'error' as const } : {}),
  }, target?.signal);
  if (!response) return { ...account, error: 'usage request failed or timed out' };
  if (!response.ok) return { ...account, error: `HTTP ${response.status} from management API` };

  let envelope: unknown;
  try {
    envelope = await response.json();
  } catch {
    return { ...account, error: 'unreadable usage response' };
  }
  if (!isRecord(envelope)) return { ...account, error: 'unreadable usage response' };
  const statusCode = numberOrNull(envelope.status_code);
  if (statusCode === null) return { ...account, error: 'unreadable usage response' };
  if (statusCode < 200 || statusCode > 299) {
    return { ...account, error: `HTTP ${statusCode} from provider` };
  }

  let body: unknown;
  try {
    body = typeof envelope.body === 'string' ? JSON.parse(envelope.body) : envelope.body;
  } catch {
    return { ...account, error: 'unreadable usage response' };
  }
  const reading = account.provider === 'codex'
    ? parseCodexWhamUsage(body)
    : isGrokProvider(account.provider)
      ? grokReading(body)
      : parseClaudeOAuthUsage(body, Date.now());
  if (!reading) return { ...account, error: 'unreadable usage response' };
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
