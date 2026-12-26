/**
 * What a Jira OAuth transport takes, answers and throws (PAN-6924 D-2). A leaf file, so
 * `jira-request.ts` and the dashboard transport it loads can share it without importing each other;
 * everyone else imports these from `jira-request.ts`.
 */

import type { NetworkPausedError } from '../network/network-call.js';
import type { RequestTimeLimitError } from '../time-limit.js';

export interface JiraOAuthRequest {
  readonly workspaceId: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly body?: unknown;
}

/** `body` is the raw JSON text of a 2xx answer, and '' for every other status. */
export interface JiraOAuthReply {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly body: string;
}

export type JiraOAuthErrorCode =
  | 'reconnect_required' | 'binding_changed' | 'not_allowed' | 'bad_request'
  | 'offline' | 'dashboard_unavailable' | 'timeout' | 'unavailable';

export class JiraOAuthError extends Error {
  /** `cause` is only ever one of our own network errors, which hold no token and no text of the provider. */
  constructor(readonly code: JiraOAuthErrorCode, message: string, cause?: NetworkPausedError | RequestTimeLimitError) {
    super(message, cause ? { cause } : undefined);
    this.name = 'JiraOAuthError';
  }
}
