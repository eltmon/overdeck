/**
 * Account key: which subscription account (or API key) served a cost event
 * (PAN-6056).
 *
 * `claude:*` and `codex:*` keys are plan accounts, whose usage a subscription
 * covers; `api` is pay-as-you-go; `unknown` means the recorder could not tell.
 * `native` is the harness's own login; `pool` is the local CLIProxy sidecar's
 * account pool. `antigravity:native` is agy's Google sign-in (PAN-6434), a plan
 * account. This module stays a leaf: it imports only the CLIProxy endpoint
 * constants.
 */
import { CLIPROXY_PORT } from '../cliproxy-endpoint.js';

export const ACCOUNT_KEYS = ['claude:native', 'claude:pool', 'codex:native', 'codex:pool', 'antigravity:native', 'api', 'unknown'] as const;
export type AccountKey = (typeof ACCOUNT_KEYS)[number];

export const PLAN_ACCOUNT_KEYS: ReadonlySet<AccountKey> = new Set<AccountKey>([
  'claude:native',
  'claude:pool',
  'codex:native',
  'codex:pool',
  'antigravity:native',
]);

/** True when the value is one of the known account keys. */
export function isAccountKey(value: unknown): value is AccountKey {
  return typeof value === 'string' && (ACCOUNT_KEYS as readonly string[]).includes(value);
}

/** The account a turn served by this Antigravity auth method bills (PAN-6434 D10). */
export function accountKeyForAntigravityMethod(method: string): AccountKey {
  return method === 'google-sign-in' ? 'antigravity:native' : 'api';
}

/** True when the key names a plan (subscription) account. */
export function isPlanAccountKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && PLAN_ACCOUNT_KEYS.has(key as AccountKey);
}

const CLIPROXY_HOST_PORTS = new Set([`127.0.0.1:${CLIPROXY_PORT}`, `localhost:${CLIPROXY_PORT}`]);

function isCliproxyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return CLIPROXY_HOST_PORTS.has(`${url.hostname}:${url.port}`);
  } catch {
    return false;
  }
}

/**
 * Claude Code / background-AI path: decide the account from the process env
 * at record time. `provider` is the event's provider. First match wins:
 * 1. ANTHROPIC_BASE_URL points at the CLIProxy sidecar: anthropic ⇒
 *    claude:pool, openai ⇒ codex:pool, anything else ⇒ api.
 * 2. ANTHROPIC_BASE_URL points anywhere else ⇒ unknown.
 * 3. ANTHROPIC_API_KEY is non-empty ⇒ api.
 * 4. provider anthropic ⇒ claude:native.
 * 5. Otherwise ⇒ unknown.
 */
export function accountKeyFromEnv(env: NodeJS.ProcessEnv, provider: string): AccountKey {
  const baseUrl = env['ANTHROPIC_BASE_URL'];
  if (baseUrl) {
    if (isCliproxyUrl(baseUrl)) {
      if (provider === 'anthropic') return 'claude:pool';
      if (provider === 'openai') return 'codex:pool';
      return 'api';
    }
    return 'unknown';
  }
  if (env['ANTHROPIC_API_KEY']) return 'api';
  if (provider === 'anthropic') return 'claude:native';
  return 'unknown';
}
