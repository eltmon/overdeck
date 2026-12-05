/**
 * PAN-6058: pure helpers moved out of plan-usage-service.ts (file-size ceiling).
 *
 * Timestamp and window helpers, the request timeout wrapper and the fixed
 * error strings the plan-usage service records on an account (NFR-4 of
 * PAN-6054: errors are fixed short strings, never upstream text).
 */
import type { PlanUsageWindow } from '@overdeck/contracts';

export const PLAN_USAGE_REQUEST_TIMEOUT_MS = 10_000;

export const PROVIDER_NAME = { claude: 'Anthropic', codex: 'OpenAI' } as const;
export const SIGN_IN_APP = { claude: 'Claude Code', codex: 'Codex' } as const;

export function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** Drop windows whose reset has passed (NFR-3). An unparseable reset is kept. */
export function current(windows: readonly PlanUsageWindow[], nowMs: number): PlanUsageWindow[] {
  return windows.filter((window) => {
    if (window.resetsAt === null) return true;
    const at = Date.parse(window.resetsAt);
    return Number.isNaN(at) || at > nowMs;
  });
}

export function planLong(provider: 'claude' | 'codex', plan: string | null): string | null {
  if (plan === null) return null;
  if (provider === 'claude') return `Claude ${plan}`;
  return plan === 'ChatGPT' ? 'ChatGPT' : `ChatGPT ${plan}`;
}

export class RequestTimeoutError extends Error {}

/** Run `fn` with an abort after `timeoutMs` (10 s by default; AbortController + setTimeout, so fake timers drive it). */
export async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs = PLAN_USAGE_REQUEST_TIMEOUT_MS): Promise<T> {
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

export function httpError(provider: 'claude' | 'codex', status: number): string {
  if (status === 401 || status === 403) return `Sign-in expired — open ${SIGN_IN_APP[provider]} to refresh it`;
  if (status === 429) return `Rate limited by ${PROVIDER_NAME[provider]}`;
  return `HTTP ${status} from provider`;
}

export function requestError(err: unknown): string {
  return err instanceof RequestTimeoutError || (err instanceof Error && err.name === 'AbortError')
    ? 'request timed out'
    : 'request failed';
}
