/**
 * PAN-6360: move a Claude Code session that is still on the old sign-in when
 * it is next used, instead of all at once. See .pan/drafts/pan-6360.md.
 *
 * The move itself lives in the dashboard (`moveStrandedSessions` in
 * src/dashboard/server/services/claude-account-sessions.ts), which owns the
 * failure map, the move queue and the one-move-at-a-time lock. The primary
 * dashboard registers its mover here at startup; any other process (the CLI's
 * `pan tell` and `pan resume`, the deacon child) asks it over HTTP, but only
 * when the pane's launch account stamp names another account.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isSameClaudeAccount, readClaudeLaunchAccount } from './claude-account.js';
import { readClaudeSignInIdentity } from './claude-auth.js';

/** Where the session is about to be used (the issue's four triggers). */
export type StrandedUseTrigger = 'composer' | 'message' | 'resume' | 'refusal';

/**
 * - `not-stranded`: nothing to move; deliver as usual.
 * - `moved`: the session now runs on the current sign-in; deliver to it.
 * - `busy`: stranded but mid-turn; never interrupted, so deliver as usual.
 * - `skipped`: no move was attempted (inside a move, no dashboard, an error); deliver as usual.
 * - `failed`: a move was attempted and the session cannot take the message now; do not deliver.
 */
export type StrandedUseOutcome =
  | { readonly outcome: 'not-stranded' | 'moved' | 'busy' | 'skipped' }
  | { readonly outcome: 'failed'; readonly error: string };

export type StrandedSessionMover = (key: string, trigger: StrandedUseTrigger) => Promise<StrandedUseOutcome>;

/** Longer than the dashboard's worst case: a 30 s lock wait plus a resume or a restart, its 10 s alive check and the 20 s composer wait. */
export const MOVE_FOR_USE_HTTP_TIMEOUT_MS = 180_000;

export interface ClaudeAccountUseDeps {
  readSignIn: typeof readClaudeSignInIdentity;
  readLaunchAccount: typeof readClaudeLaunchAccount;
  /** POST to the dashboard; null when it did not answer or answered non-2xx. Throws only on the client timeout. */
  askDashboard: (key: string, trigger: StrandedUseTrigger) => Promise<StrandedUseOutcome | null>;
}

let registeredMover: StrandedSessionMover | null = null;
const insideMove = new AsyncLocalStorage<true>();

/** The primary dashboard registers its in-process mover; null unregisters it (tests). */
export function registerStrandedSessionMover(mover: StrandedSessionMover | null): void {
  registeredMover = mover;
}

/**
 * Runs `fn` as part of a move. A delivery made inside it (for example
 * `resumeAgent`'s own continue prompt) never starts another move, so a move
 * can never wait on itself.
 */
export function runInsideAccountMove<T>(fn: () => Promise<T>): Promise<T> {
  return insideMove.run(true, fn);
}

/** The HTTP client lost the dashboard mid-move; the pane may be closing, so the caller must not deliver. */
export class MoveForUseTimeoutError extends Error {}

const CONNECTION_NEVER_MADE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOENT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

/** fetch wraps the socket error in `cause`; the raw socket request throws it directly. */
function connectionNeverMade(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && CONNECTION_NEVER_MADE_CODES.has(code);
}

async function askDashboardOverHttp(key: string, trigger: StrandedUseTrigger): Promise<StrandedUseOutcome | null> {
  const { dashboardFetch } = await import('./dashboard-client/agent-credential.js');
  let response: Response;
  try {
    response = await dashboardFetch('/api/plan-usage/accounts/move-for-use', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, trigger }),
      signal: AbortSignal.timeout(MOVE_FOR_USE_HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new MoveForUseTimeoutError();
    // Only a request that never reached the dashboard is safe to skip; a drop
    // after it was sent may leave the pane mid-move, the same as a timeout.
    if (connectionNeverMade(error)) return null;
    throw new MoveForUseTimeoutError('The connection to the dashboard dropped during the account move');
  }
  if (!response.ok) return null;
  const body = await response.json() as Partial<{ outcome: string; error: string }>;
  if (body.outcome === 'failed') return { outcome: 'failed', error: body.error ?? 'The move failed' };
  if (body.outcome === 'not-stranded' || body.outcome === 'moved' || body.outcome === 'busy' || body.outcome === 'skipped') {
    return { outcome: body.outcome };
  }
  return null;
}

const defaultDeps: ClaudeAccountUseDeps = {
  readSignIn: () => readClaudeSignInIdentity(),
  readLaunchAccount: (key) => readClaudeLaunchAccount(key),
  askDashboard: askDashboardOverHttp,
};

/**
 * Out of process: only a stamp that names another account is worth a dashboard
 * round trip. Only `claude-code` panes are stamped, so other harnesses never
 * pass. A pane with no stamp (launched before PAN-6352) is left to the
 * dashboard's refusal watcher.
 */
async function stampNamesAnotherAccount(key: string, deps: ClaudeAccountUseDeps): Promise<boolean> {
  const signIn = await deps.readSignIn();
  if (!signIn) return false;
  const stamp = await deps.readLaunchAccount(key);
  return stamp !== null && !isSameClaudeAccount(stamp, signIn);
}

/**
 * Moves `key` onto the current Claude sign-in if it is stranded, before the
 * caller uses it. Never throws. Only `failed` means "do not deliver now".
 */
export async function ensureOnCurrentClaudeAccount(
  key: string,
  trigger: StrandedUseTrigger,
  overrides: Partial<ClaudeAccountUseDeps> = {},
): Promise<StrandedUseOutcome> {
  if (insideMove.getStore()) return { outcome: 'skipped' };
  const deps: ClaudeAccountUseDeps = { ...defaultDeps, ...overrides };
  try {
    if (registeredMover) return await registeredMover(key, trigger);
    if (!(await stampNamesAnotherAccount(key, deps))) return { outcome: 'not-stranded' };
    return (await deps.askDashboard(key, trigger)) ?? { outcome: 'skipped' };
  } catch (error) {
    if (error instanceof MoveForUseTimeoutError) {
      return { outcome: 'failed', error: error.message || 'The dashboard did not finish moving this session to the current Claude account in 3 minutes' };
    }
    console.warn(`[claude-account-use] ${key}: account check skipped (${error instanceof Error ? error.message : String(error)})`);
    return { outcome: 'skipped' };
  }
}
