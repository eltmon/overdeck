/**
 * Call the running dashboard from a CLI verb with this machine's internal token
 * (PAN-3762; moved out of `pair.ts` in PAN-4645 so `pan machines` and
 * `pan pair` share it without an import cycle). Imports only Commander-free
 * leaf code; config and the token module load inside the call.
 */
export class DashboardUnreachableError extends Error {}

/**
 * Call the running dashboard with this process's credential (the internal token, or in an
 * isolated agent the agent token over the agent socket, PAN-5754). Throws
 * DashboardUnreachableError when nothing answers; an unreadable agent token is rethrown as is.
 */
export async function callDashboard(
  path: string,
  init: { method: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response> {
  const { AgentCredentialError, dashboardFetch } = await import('../../lib/dashboard-client/agent-credential.js');
  try {
    return await dashboardFetch(path, {
      method: init.method,
      headers: { 'Content-Type': 'application/json', ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (error) {
    if (error instanceof AgentCredentialError) throw error;
    throw new DashboardUnreachableError((error as Error).message, { cause: error });
  }
}

export function isDashboardUnreachable(error: unknown): boolean {
  return error instanceof DashboardUnreachableError;
}

/** Errors that mean the request never reached a server: no connection was made. */
const CONNECTION_NEVER_MADE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * PAN-5809: true only when the call failed before any connection was made (a
 * refused connection, an unknown host, a connect timeout), so the dashboard
 * never received the request. A timeout or a dropped socket after connecting
 * is false: the dashboard may have received the request and may still be
 * acting on it. Walks the `cause` chain and AggregateError members.
 */
export function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const { code, cause, errors } = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === 'string' && CONNECTION_NEVER_MADE_CODES.has(code)) return true;
    pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return false;
}

/** The dashboard's `{ error }` body, else the HTTP status. */
export async function errorText(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
  if (typeof body?.message === 'string') return body.message;
  return typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`;
}
