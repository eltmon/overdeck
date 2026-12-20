/**
 * The Jira OAuth transport interface and its request allowlist (PAN-6924, PRD D-2 and WI-5 step 6).
 *
 * An OAuth Jira call never carries a token here: it names the grant (`workspaceId`), a method, a
 * relative REST v3 path and a JSON body. The primary dashboard registers the transport that holds the
 * token cache; every other process has none registered and uses the default slot, which goes through
 * the primary. `JiraRestApi` keeps the only 429 loop and the only status mapping, so a transport
 * returns a 429 like any other status.
 *
 * `parseJiraOAuthRequest` is the whole list of what may be sent. It accepts the calls `JiraTracker`
 * makes on Cloud, with the query parameters those calls use, and refuses everything else, so the
 * dashboard route built on it is not a general Jira proxy. There is no network code in this file; the
 * default slot loads `jira-dashboard-transport.ts` when it is first used.
 */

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
  constructor(readonly code: JiraOAuthErrorCode, message: string) {
    super(message);
    this.name = 'JiraOAuthError';
  }
}

export type JiraOAuthTransport = (request: JiraOAuthRequest) => Promise<JiraOAuthReply>;

/** The transport of a process that registered none: ask the primary dashboard to make the call. */
const defaultTransport: JiraOAuthTransport = async (request) => {
  const { requestJiraThroughDashboard } = await import('./jira-dashboard-transport.js');
  const answer = await requestJiraThroughDashboard(request);
  if ('code' in answer) throw new JiraOAuthError(answer.code, answer.message);
  return answer;
};

let registered: JiraOAuthTransport | null = null;

/** The primary dashboard registers its direct transport at boot and clears it (null) at shutdown. */
export function setJiraOAuthTransport(transport: JiraOAuthTransport | null): void {
  registered = transport;
}

export function currentJiraOAuthTransport(): JiraOAuthTransport {
  return registered ?? defaultTransport;
}

/** Largest JSON body of one request, in UTF-8 bytes. */
export const JIRA_OAUTH_BODY_MAX_BYTES = 1_048_576;
const MAX_PATH_CHARS = 16_384;
const WORKSPACE_ID_RE = /^[0-9a-f]{64}$/;
/** What `encodeURIComponent` and `URLSearchParams` produce, plus the commas of a plain field list. */
const QUERY_RE = /^[A-Za-z0-9\-._~!*'()%+=&,]*$/;

const FIELDS = /^[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*$/;
const TEXT = /^[^]+$/;
const PAGE = /^(100|[1-9]\d?)$/;
const KEY = '[A-Z]{1,10}-\\d+';

interface AllowedCall {
  readonly method: JiraOAuthRequest['method'];
  /** Matched against the whole path before `?`. */
  readonly path: RegExp;
  /** Each query parameter the call may carry, and what its decoded value must look like. */
  readonly query?: Readonly<Record<string, RegExp>>;
}

const call = (method: AllowedCall['method'], path: string, query?: AllowedCall['query']): AllowedCall =>
  ({ method, path: new RegExp(`^/rest/api/3${path}$`), ...(query ? { query } : {}) });

const ALLOWED: readonly AllowedCall[] = [
  call('GET', '/myself'),
  call('GET', '/user/search', { query: TEXT }),
  call('GET', '/search/jql', { jql: TEXT, fields: FIELDS, maxResults: PAGE, nextPageToken: TEXT }),
  call('GET', `/issue/${KEY}`, { fields: FIELDS, expand: /^changelog$/ }),
  call('GET', `/issue/${KEY}/comment`, { orderBy: /^-?created$/, maxResults: PAGE }),
  call('GET', `/issue/${KEY}/comment/\\d{1,20}`),
  call('GET', `/issue/${KEY}/transitions`),
  call('POST', '/issue'),
  call('POST', `/issue/${KEY}/comment`),
  call('POST', `/issue/${KEY}/transitions`),
  call('POST', `/issue/${KEY}/remotelink`),
  call('PUT', `/issue/${KEY}`),
  call('PUT', `/issue/${KEY}/comment/\\d{1,20}`, { notifyUsers: /^false$/ }),
];

/** The request, or a `bad_request` JiraOAuthError that names the rule and never quotes the input. */
export function parseJiraOAuthRequest(value: unknown): JiraOAuthRequest {
  if (!isRecord(value)) throw refuse('it is not an object');
  for (const key of Object.keys(value)) {
    if (!['workspaceId', 'method', 'path', 'body'].includes(key)) throw refuse('it has an unknown field');
  }
  const { workspaceId, method, path, body } = value;
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) throw refuse('its workspaceId is not valid');
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') throw refuse('its method is not allowed');
  if (typeof path !== 'string' || path.length > MAX_PATH_CHARS) throw refuse('its path is not valid');

  const mark = path.indexOf('?');
  const route = mark === -1 ? path : path.slice(0, mark);
  const allowed = ALLOWED.find(candidate => candidate.method === method && candidate.path.test(route));
  if (allowed === undefined) throw refuse('Overdeck does not make that call');
  if (mark !== -1) checkQuery(path.slice(mark + 1), allowed.query ?? {});

  if (method === 'GET') {
    if (body !== undefined) throw refuse('a GET carries no body');
    return { workspaceId, method, path };
  }
  if (!isRecord(body)) throw refuse('its body is not an object');
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > JIRA_OAUTH_BODY_MAX_BYTES) throw refuse('its body is larger than 1 MiB');
  return { workspaceId, method, path, body };
}

function checkQuery(raw: string, allowed: Readonly<Record<string, RegExp>>): void {
  if (!QUERY_RE.test(raw)) throw refuse('its query is not encoded');
  const seen = new Set<string>();
  for (const pair of raw.split('&')) {
    const equals = pair.indexOf('=');
    const name = equals === -1 ? pair : pair.slice(0, equals);
    const rule = Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (rule === undefined) throw refuse('it has an unknown query parameter');
    if (seen.has(name)) throw refuse('it repeats a query parameter');
    seen.add(name);
    let decoded: string;
    try {
      decoded = decodeURIComponent(pair.slice(equals + 1).replace(/\+/g, ' '));
    } catch {
      throw refuse('its query is not encoded');
    }
    if (equals === -1 || !rule.test(decoded)) throw refuse('a query parameter has a value Overdeck does not send');
  }
}

function refuse(reason: string): JiraOAuthError {
  return new JiraOAuthError('bad_request', `The Jira request was refused: ${reason}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
