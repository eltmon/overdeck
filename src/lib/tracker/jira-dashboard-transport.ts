/**
 * Jira OAuth requests from a process that is not the primary dashboard (PAN-6924, PRD D-2, D-10): the
 * CLI, the deacon child, a peer dashboard and self jobs. They hold no overdeck.ai socket and no token,
 * so they ask the primary to make the call over this machine's own dashboard credential.
 *
 * `jira-request.ts` loads this file when no transport is registered and turns a failure into a
 * `JiraOAuthError`. This file must not import that one back, so the shared types are in
 * `jira-oauth-types.ts`. Nothing is ever sent twice: a write whose answer was lost says its outcome is
 * unknown.
 */
import { RequestTimeLimitError, withRequestLimit } from '../time-limit.js';
import type { JiraOAuthErrorCode, JiraOAuthReply, JiraOAuthRequest } from './jira-oauth-types.js';

export interface JiraDashboardFailure {
  readonly code: JiraOAuthErrorCode;
  readonly message: string;
}

/** Longer than the primary's own 30 s for Jira, so its answer normally arrives first. */
export const JIRA_DASHBOARD_TIMEOUT_MS = 40_000;
const ROUTE = '/api/anywhere/integrations/jira/request';
const CODES: readonly JiraOAuthErrorCode[] = [
  'reconnect_required', 'binding_changed', 'not_allowed', 'bad_request', 'offline', 'dashboard_unavailable', 'timeout', 'unavailable',
];
/** The connection was never made, so the request was certainly not sent. */
const NOT_SENT: readonly unknown[] = ['ECONNREFUSED', 'ENOENT', 'ENOTFOUND', 'EHOSTUNREACH'];

const down: JiraDashboardFailure = {
  code: 'dashboard_unavailable',
  message: 'This Jira site is connected through the Overdeck dashboard, which is not running. Start it with: pan up',
};

export async function requestJiraThroughDashboard(request: JiraOAuthRequest): Promise<JiraOAuthReply | JiraDashboardFailure> {
  const { AgentCredentialError, dashboardFetch } = await import('../dashboard-client/agent-credential.js');
  try {
    return await withRequestLimit('Jira request through the dashboard', JIRA_DASHBOARD_TIMEOUT_MS, async (signal) => {
      const response = await dashboardFetch(ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal,
      });
      const body = parse(await response.text());
      return response.status === 200 ? replyOf(body) : failureOf(response.status, body);
    });
  } catch (error) {
    if (error instanceof AgentCredentialError) return notAllowed;
    if (error instanceof RequestTimeLimitError) return { code: 'timeout', message: `The dashboard did not answer within ${JIRA_DASHBOARD_TIMEOUT_MS / 1000} s.` };
    if (request.method === 'GET' || NOT_SENT.includes(codeOf(error))) return down;
    return {
      code: 'unavailable',
      message: 'The connection to the dashboard was lost, so it is not known whether the change was made. It was not sent again; check the issue in Jira first.',
    };
  }
}

const notAllowed: JiraDashboardFailure = {
  code: 'not_allowed',
  message: 'This process may not read Jira through the dashboard. Open the issue in the Overdeck dashboard instead.',
};

function replyOf(body: unknown): JiraOAuthReply | JiraDashboardFailure {
  if (isRecord(body)) {
    const { status, retryAfter, body: text } = body;
    if (typeof status === 'number' && (retryAfter === null || typeof retryAfter === 'string') && typeof text === 'string') return { status, retryAfter, body: text };
  }
  return { code: 'unavailable', message: 'The dashboard sent an answer Overdeck cannot read.' };
}

/** The route names a code; anything else is the dashboard's own gate, or a dashboard without the route. */
function failureOf(status: number, body: unknown): JiraDashboardFailure {
  if (isRecord(body) && typeof body['error'] === 'string') {
    const code = CODES.find(known => known === body['code']);
    if (code !== undefined) return { code, message: body['error'] };
  }
  if (status === 401 || status === 403) return notAllowed;
  if (status === 404) return { code: 'dashboard_unavailable', message: 'The running dashboard is too old for connected Jira sites. Restart it with: pan restart' };
  return { code: 'unavailable', message: `The dashboard could not make the Jira request (HTTP ${status}).` };
}

/** undici puts the socket error in `cause`; a raw request rejects with it directly. */
function codeOf(error: unknown): unknown {
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  return code ?? cause?.code;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
