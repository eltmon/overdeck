/**
 * Jira REST client (PAN-5152).
 *
 * Thin wrapper around `fetch` for Jira Cloud (REST v3, Basic `email:token`)
 * and Jira Data Center (REST v2, Bearer personal access token). Every request
 * has a 30 s timeout built from an AbortController plus setTimeout (happy-dom
 * ignores fake timers in AbortSignal.timeout), and HTTP 429 is retried after
 * `Retry-After` seconds, at most 3 times.
 *
 * A site connected with Connect Jira (PAN-6924) has no token here: each request
 * goes to the process's OAuth transport (`jira-request.ts`) as a relative v3
 * path, always as Cloud. Both ways share the 429 loop and the 404 mapping.
 *
 * The token, the email and the Authorization header never appear in an error
 * message or a log line: messages quote the method, the URL path and the HTTP
 * status only (NFR-3).
 */

import { Effect } from 'effect';
import { TrackerError } from '../errors.js';
import { outboundCall } from '../network/outbound.js';
import { RequestTimeLimitError, withRequestLimit } from '../time-limit.js';
import { IssueNotFoundError, TrackerAuthError } from './interface.js';
import { isCloudJiraSite, JIRA_RECONNECT_FIX, jiraCredentialFix, type JiraCredentials } from './jira-config.js';
import { currentJiraOAuthTransport, JiraOAuthError, type JiraOAuthRequest } from './jira-request.js';

export type JiraDeployment = 'cloud' | 'datacenter';

export type JiraRestApiOptions = JiraCredentials & {
  /** Ignored for an OAuth site, which is always Cloud. */
  deployment?: JiraDeployment;
  fetchImpl?: typeof fetch;
};

export type JiraRequestError = TrackerError | TrackerAuthError | IssueNotFoundError;

/**
 * Whether Jira answered HTTP 400. Jira Cloud uses it for an invalid request and also for an edit the
 * account may not make: `PUT …/comment/{id}` documents 400, not 403, for a missing edit permission.
 */
export function isJiraBadRequest(error: unknown): boolean {
  return error instanceof TrackerError && error.tracker === 'jira' && /: 400$/.test(error.message);
}

export const JIRA_REQUEST_TIMEOUT_MS = 30_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 60;

/** REST API prefix for a deployment: v3 on Cloud, v2 on Data Center. */
export function apiPath(deployment: JiraDeployment, suffix: string): string {
  const version = deployment === 'cloud' ? '3' : '2';
  return `/rest/api/${version}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
}

/** Trim a site URL's trailing slashes and require an http(s) scheme. */
export function normalizeJiraSite(site: string): string {
  const trimmed = site.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]/i.test(trimmed)) {
    throw new TrackerAuthError({
      tracker: 'jira',
      message: `Jira site URL must start with https:// or http://. ${jiraCredentialFix()}`,
    });
  }
  return trimmed;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryAfterMs(header: string | null): number {
  const seconds = header === null ? NaN : Number.parseInt(header, 10);
  const safe = Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(safe, MAX_RETRY_AFTER_SECONDS) * 1000;
}

/** One request whose body `read` consumes, all within 30 s. Rejects with a `RequestTimeLimitError` when that passes. */
function requestWithinLimit<T>(
  fetchImpl: typeof fetch, url: string, init: RequestInit, read: (response: Response) => Promise<T>,
): Promise<T> {
  return withRequestLimit('Jira request', JIRA_REQUEST_TIMEOUT_MS, (signal) => (
    outboundCall(url, { signal, write: init.method !== 'GET' }, async () => read(await fetchImpl(url, { ...init, signal })))
  ));
}

const deploymentCache = new Map<string, JiraDeployment>();

/**
 * Detect a site's deployment type (D-16). A `*.atlassian.net` host is Cloud
 * with no request. Otherwise one unauthenticated `GET /rest/api/2/serverInfo`
 * decides it: `deploymentType === 'Cloud'` is Cloud, anything else Data
 * Center. A successful probe is cached per site for the process lifetime; a
 * failed probe falls back to Data Center and is not cached.
 */
export async function detectJiraDeployment(site: string, fetchImpl: typeof fetch = fetch): Promise<JiraDeployment> {
  return await probeJiraDeployment(site, fetchImpl) ?? 'datacenter';
}

/** Null when the site gave no answer. */
async function probeJiraDeployment(site: string, fetchImpl: typeof fetch): Promise<JiraDeployment | null> {
  const normalized = normalizeJiraSite(site);
  if (isCloudJiraSite(normalized)) return 'cloud';
  const cached = deploymentCache.get(normalized);
  if (cached) return cached;
  try {
    const info = await requestWithinLimit(fetchImpl, `${normalized}/rest/api/2/serverInfo`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, async (response) => (response.ok ? await response.json() as { deploymentType?: string } : null));
    if (!info) return 'datacenter';
    const deployment: JiraDeployment = info.deploymentType === 'Cloud' ? 'cloud' : 'datacenter';
    deploymentCache.set(normalized, deployment);
    return deployment;
  } catch {
    return null;
  }
}

/** One answer, from Jira itself or from the OAuth transport. */
interface JiraAnswer {
  readonly status: number;
  readonly retryAfter: string | null;
  text(): Promise<string>;
}

export class JiraRestApi {
  readonly site: string;
  private readonly credentials: JiraCredentials;
  private readonly fetchImpl: typeof fetch;
  private deployment: JiraDeployment | undefined;

  constructor(options: JiraRestApiOptions) {
    this.site = normalizeJiraSite(options.site);
    this.credentials = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.deployment = options.kind === 'oauth' ? 'cloud' : options.deployment;
  }

  /** The deployment type: configured, else detected once and remembered. */
  resolveDeployment(): Effect.Effect<JiraDeployment> {
    const known = this.deployment;
    if (known) return Effect.succeed(known);
    return Effect.promise(() => probeJiraDeployment(this.site, this.fetchImpl)).pipe(
      // Without an answer Data Center is a guess: good for this call, and the next one asks again.
      Effect.map((deployment) => {
        if (deployment) this.deployment = deployment;
        return deployment ?? 'datacenter';
      }),
    );
  }

  /** Request an API path relative to the version prefix, e.g. `api('GET', '/issue/PROJ-1')`. */
  api<T>(method: string, suffix: string, body?: unknown): Effect.Effect<T, JiraRequestError> {
    return this.resolveDeployment().pipe(
      Effect.flatMap(deployment => this.request<T>(method, apiPath(deployment, suffix), body)),
    );
  }

  /** Request a full path that starts with `/rest/api/`. */
  request<T>(method: string, path: string, body?: unknown): Effect.Effect<T, JiraRequestError> {
    const self = this;
    const routePath = path.split('?')[0];
    const operation = `${method.toUpperCase()} ${routePath}`;
    const fail = (message: string, cause?: unknown) =>
      new TrackerError({ tracker: 'jira', operation, message, cause });

    return Effect.gen(function* () {
      const send = yield* self.sender(method.toUpperCase(), path, body, fail);

      let response: JiraAnswer;
      for (let attempt = 0; ; attempt++) {
        response = yield* send;
        if (response.status !== 429) break;
        if (attempt >= MAX_RATE_LIMIT_RETRIES) {
          return yield* Effect.fail(fail(`Jira ${operation} failed: rate limited (HTTP 429)`));
        }
        const waitMs = retryAfterMs(response.retryAfter);
        yield* Effect.promise(() => delay(waitMs));
      }

      if (response.status === 401 || response.status === 403) {
        return yield* Effect.fail(new TrackerAuthError({ tracker: 'jira', message: self.refusalMessage(response.status) }));
      }
      if (response.status === 404) {
        const issueKey = /\/issue\/([^/]+)/.exec(routePath)?.[1];
        if (issueKey) return yield* Effect.fail(new IssueNotFoundError({ id: decodeURIComponent(issueKey), tracker: 'jira' }));
      }
      if (response.status < 200 || response.status > 299) {
        return yield* Effect.fail(fail(`Jira ${operation} failed: ${response.status}`));
      }
      if (response.status === 204) return undefined as T;

      const ok = response;
      const text = yield* Effect.tryPromise({
        try: () => ok.text(),
        catch: cause => fail(`Jira ${operation} failed: unreadable response body`, cause),
      });
      if (!text) return undefined as T;
      return yield* Effect.try({
        try: () => JSON.parse(text) as T,
        catch: cause => fail(`Jira ${operation} failed: invalid JSON response`, cause),
      });
    });
  }

  /** One attempt of a request, prepared once: direct with a token, or through the OAuth transport. */
  private sender(
    method: string, path: string, body: unknown, fail: (message: string, cause?: unknown) => TrackerError,
  ): Effect.Effect<Effect.Effect<JiraAnswer, JiraRequestError>, JiraRequestError> {
    const operation = `${method} ${path.split('?')[0]}`;
    const { credentials } = this;
    if (credentials.kind === 'oauth') {
      const request = { workspaceId: credentials.workspaceId, method, path, ...(body === undefined ? {} : { body }) } as JiraOAuthRequest;
      return Effect.succeed(Effect.tryPromise({
        try: async (): Promise<JiraAnswer> => {
          const reply = await currentJiraOAuthTransport()(request);
          return { status: reply.status, retryAfter: reply.retryAfter, text: async () => reply.body };
        },
        catch: cause => this.transportFailure(method, operation, cause, fail),
      }));
    }
    return this.resolveDeployment().pipe(
      Effect.flatMap(deployment => this.authorizationHeader(deployment, credentials.token, credentials.email)),
      Effect.map((authorization) => {
        const init: RequestInit = {
          method,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authorization },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        };
        return Effect.tryPromise({
          try: async (): Promise<JiraAnswer> => {
            // Only a success body is used. It is read inside the limit; one that cannot be read is reported by `text`.
            return requestWithinLimit(this.fetchImpl, `${this.site}${path}`, init, async (response) => {
              const used = response.status >= 200 && response.status <= 299 && response.status !== 204;
              const text = used ? response.text() : Promise.resolve('');
              await text.catch(() => undefined);
              return { status: response.status, retryAfter: response.headers.get('Retry-After'), text: () => text };
            });
          },
          catch: cause =>
            cause instanceof RequestTimeLimitError
              ? fail(`Jira ${operation} timed out after ${JIRA_REQUEST_TIMEOUT_MS / 1000} s`, cause)
              : fail(`Jira ${operation} failed: network error`, cause),
        });
      }),
    );
  }

  /** The transport's own errors are already free of tokens and provider text; `cause` keeps their code. */
  private transportFailure(method: string, operation: string, cause: unknown, fail: (message: string, cause?: unknown) => TrackerError): JiraRequestError {
    if (!(cause instanceof JiraOAuthError)) return fail(`Jira ${operation} failed: network error`);
    if (cause.code === 'reconnect_required') return new TrackerAuthError({ tracker: 'jira', message: this.refusalMessage(401) });
    if (cause.code === 'timeout') {
      return method === 'GET'
        ? fail(`Jira ${operation} timed out`, cause)
        : fail(`Jira ${operation} timed out, so its outcome is unknown. It was not sent again; check the issue in Jira first`, cause);
    }
    return fail(`Jira ${operation} failed: ${cause.message}`, cause);
  }

  private refusalMessage(status: number): string {
    if (this.credentials.kind !== 'oauth') return `Jira rejected the credentials (HTTP ${status}). ${jiraCredentialFix()}`;
    return status === 401
      ? `The Jira connection for ${this.site} no longer works. ${JIRA_RECONNECT_FIX}`
      : `Your Jira account has no permission for this on ${this.site} (HTTP 403). Ask a Jira administrator for access to the site or project.`;
  }

  private authorizationHeader(deployment: JiraDeployment, token: string, email: string | undefined): Effect.Effect<string, TrackerAuthError> {
    if (deployment === 'datacenter') return Effect.succeed(`Bearer ${token}`);
    if (!email) {
      return Effect.fail(new TrackerAuthError({
        tracker: 'jira',
        message: `Jira Cloud needs an account email with the API token. ${jiraCredentialFix()}`,
      }));
    }
    return Effect.succeed(`Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`);
  }
}
