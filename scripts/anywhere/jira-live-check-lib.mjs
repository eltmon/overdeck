// jira-live-check-lib.mjs — pure logic for the Jira sign-in live check (PAN-6928 WI-1).
//
// Every I/O is injected: `fetch` and `now` come from the caller, so the unit tests run with no
// network and no real timers. The CLI is scripts/anywhere/jira-live-check.mjs.
//
// Rules this module keeps (PAN-6928 NFR-1, NFR-3):
//   - Each function sends only the requests it documents, once each, and never retries one.
//   - A missing or malformed input is a named failure, never a pass.
//   - A step's detail holds HTTP statuses, OAuth error codes and the Worker's own error codes only.
//     Response text is never echoed, so a token in a response body cannot reach the output.
//   - exchangeCode and refreshGrant return tokens to the caller, which writes them to a mode-0600
//     file and prints none of them.
//
// The scope list is a literal here on purpose: it must equal production's JIRA_SCOPES
// (services/connect/src/integrations/jira-api.ts) without importing the Worker's code.

export const JIRA_AUTHORIZE_URL = 'https://auth.atlassian.com/authorize';
export const JIRA_TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
export const JIRA_RESOURCES_URL = 'https://api.atlassian.com/oauth/token/accessible-resources';
export const JIRA_SCOPES = ['read:jira-work', 'write:jira-work', 'read:jira-user', 'offline_access'];
export const DEFAULT_CONNECT = 'https://connect.overdeck.ai';
export const DEFAULT_ACCOUNT = 'https://account.overdeck.ai';
export const JIRA_REQUEST_ROUTE = '/api/anywhere/integrations/jira/request';
export const INTERNAL_TOKEN_HEADER = 'x-overdeck-internal-token';
export const REMOTE_LINK_URL = 'https://example.com/odk-check';

/** Error codes the connect Worker, the account Worker and the dashboard route answer with. */
const KNOWN_ERROR_CODES = new Set([
  'jira_not_configured',
  'not_found',
  'reconnect_required',
  'binding_changed',
  'not_allowed',
  'bad_request',
  'offline',
  'dashboard_unavailable',
  'timeout',
  'unavailable',
]);

/** OAuth 2.0 error codes Atlassian's token endpoint answers with (RFC 6749 section 5.2). */
const OAUTH_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'access_denied',
]);

const WORKSPACE_ID_RE = /^[0-9a-f]{64}$/;
/** The dashboard route allows `[A-Z]{1,10}-\d+` issue keys only (src/lib/tracker/jira-request.ts). */
const PROJECT_KEY_RE = /^[A-Z]{1,10}$/;
const ISSUE_KEY_RE = /^[A-Z]{1,10}-\d+$/;
const TRANSITION_ID_RE = /^\d{1,20}$/;
const CLOUD_ID_RE = /^[0-9A-Za-z-]{1,64}$/;
const SCOPE_RE = /^[a-z:_-]{1,64}$/;
const TOKEN_RE = /^[\x21-\x7e]{1,16384}$/;

const SCAN_WORDS = ['access_token', 'refresh_token', 'client_secret', 'Authorization:', 'ATATT'];
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const LONG_RUN_RE = /[A-Za-z0-9_-]{40,}/g;
const HEX_RE = /^[0-9a-fA-F]+$/;

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(body, known) {
  if (!isRecord(body)) return null;
  for (const field of ['code', 'error']) {
    const value = body[field];
    if (typeof value === 'string' && known.has(value)) return value;
  }
  return null;
}

function statusDetail(status, body, known = KNOWN_ERROR_CODES) {
  const code = errorCode(body, known);
  return code === null ? `HTTP ${status}` : `HTTP ${status} ${code}`;
}

/** One output line per step: "ok   <step>" or "FAILED <step>: <detail>". */
export function stepLines(steps) {
  return steps.map((s) => (s.ok ? `ok   ${s.name}${s.detail ? ` ${s.detail}` : ''}` : `FAILED ${s.name}: ${s.detail}`));
}

/**
 * Checks that both Workers run the code from PAN-6924 and PAN-6957 with Jira configured (WI-1 health).
 * Exactly three requests, each sent once:
 *   GET <connect>/healthz                 200 with `jira: true`
 *   GET <connect>/i/jira/install          400 (expired link), not 503 (no secrets or paused) or 404
 *   GET <account>/auth/connect-install    400 (invalid request), not 404 (old Worker) or 503
 * @returns {Promise<{ steps: { name: string, ok: boolean, detail: string }[], ok: boolean }>}
 */
export async function checkHealth({ connect = DEFAULT_CONNECT, account = DEFAULT_ACCOUNT, fetch }) {
  const connectBase = connect.replace(/\/+$/, '');
  const accountBase = account.replace(/\/+$/, '');
  const steps = [];

  async function step(name, run) {
    try {
      steps.push({ name, ...(await run()) });
    } catch {
      steps.push({ name, ok: false, detail: 'unreachable' });
    }
  }

  await step('healthz', async () => {
    const response = await fetch(`${connectBase}/healthz`, { redirect: 'manual' });
    const body = await readJson(response);
    if (response.status !== 200 || !isRecord(body)) return { ok: false, detail: statusDetail(response.status, body) };
    if (!('jira' in body)) return { ok: false, detail: 'jira missing from healthz (the Worker predates PAN-6924)' };
    if (body.jira !== true) return { ok: false, detail: 'jira false in healthz (secrets missing or sign-in paused)' };
    return { ok: true, detail: 'HTTP 200 jira true' };
  });

  await step('jira-install', async () => {
    const response = await fetch(`${connectBase}/i/jira/install`, { redirect: 'manual' });
    const body = await readJson(response);
    const detail = statusDetail(response.status, body);
    if (response.status === 400) return { ok: true, detail };
    if (response.status === 503) return { ok: false, detail: `${detail} (jira sign-in not configured or paused)` };
    return { ok: false, detail };
  });

  await step('owner-check', async () => {
    const response = await fetch(`${accountBase}/auth/connect-install`, { redirect: 'manual' });
    const body = await readJson(response);
    const detail = statusDetail(response.status, body);
    if (response.status === 400) return { ok: true, detail };
    if (response.status === 404) return { ok: false, detail: `${detail} (owner check not deployed)` };
    if (response.status === 503) return { ok: false, detail: `${detail} (owner check not available)` };
    return { ok: false, detail };
  });

  return { steps, ok: steps.every((s) => s.ok) };
}

/** Atlassian's consent screen, built exactly as production's jiraAuthorizeUrl builds it. */
export function authorizeUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: clientId,
    scope: JIRA_SCOPES.join(' '),
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  return `${JIRA_AUTHORIZE_URL}?${params.toString()}`;
}

async function tokenCall({ fetch, clientId, clientSecret, grant }) {
  let response;
  try {
    response = await fetch(JIRA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...grant, client_id: clientId, client_secret: clientSecret }),
      redirect: 'manual',
    });
  } catch {
    return { ok: false, status: null, detail: 'unreachable' };
  }
  const body = await readJson(response);
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, status: response.status, detail: statusDetail(response.status, body, OAUTH_ERROR_CODES) };
  }
  const accessToken = isRecord(body) ? body.access_token : undefined;
  const refreshToken = isRecord(body) ? body.refresh_token : undefined;
  const expiresIn = isRecord(body) ? body.expires_in : undefined;
  if (typeof accessToken !== 'string' || !TOKEN_RE.test(accessToken)) return { ok: false, status: response.status, detail: 'answer has no usable access token' };
  if (typeof refreshToken !== 'string' || !TOKEN_RE.test(refreshToken)) return { ok: false, status: response.status, detail: 'answer has no usable refresh token' };
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return { ok: false, status: response.status, detail: 'answer has no usable expires_in' };
  return { ok: true, status: response.status, detail: `HTTP ${response.status}`, tokens: { accessToken, refreshToken, expiresIn } };
}

/** Exchanges one consent's code. One POST to the token endpoint. */
export function exchangeCode({ clientId, clientSecret, code, redirectUri, fetch }) {
  return tokenCall({ fetch, clientId, clientSecret, grant: { grant_type: 'authorization_code', code, redirect_uri: redirectUri } });
}

/** Refreshes one chain. Atlassian rotates the refresh token, so the caller must store the new one. */
export function refreshGrant({ clientId, clientSecret, refreshToken, fetch }) {
  return tokenCall({ fetch, clientId, clientSecret, grant: { grant_type: 'refresh_token', refresh_token: refreshToken } });
}

/**
 * Lists the sites an access token reaches. One GET. Returns cloudIds and scopes only.
 * @returns {Promise<{ ok: boolean, status: number | null, detail: string, sites?: { cloudId: string, scopes: string[] }[] }>}
 */
export async function readResources({ accessToken, fetch }) {
  let response;
  try {
    response = await fetch(JIRA_RESOURCES_URL, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
      redirect: 'manual',
    });
  } catch {
    return { ok: false, status: null, detail: 'unreachable' };
  }
  const body = await readJson(response);
  if (response.status !== 200) return { ok: false, status: response.status, detail: statusDetail(response.status, body, OAUTH_ERROR_CODES) };
  if (!Array.isArray(body)) return { ok: false, status: response.status, detail: 'answer is not a site list' };
  const sites = [];
  for (const entry of body) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !CLOUD_ID_RE.test(entry.id)) {
      return { ok: false, status: response.status, detail: 'answer has a site without a usable cloudId' };
    }
    const scopes = Array.isArray(entry.scopes) ? entry.scopes.filter((s) => typeof s === 'string' && SCOPE_RE.test(s)) : [];
    sites.push({ cloudId: entry.id, scopes });
  }
  return { ok: true, status: response.status, detail: `HTTP ${response.status}`, sites };
}

function parseInner(text) {
  if (typeof text !== 'string' || text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Runs the PRD D-6 sequence for one grant through the test machine's own Jira request route, the
 * path every non-dashboard Overdeck process uses. Seven calls at most; it stops at the first one
 * that is not 2xx. Each step's detail is a status and, for the created issue, its key.
 * @returns {Promise<{ steps: { name: string, ok: boolean, detail: string }[], ok: boolean, key: string | null }>}
 */
export async function exerciseGrant({ dashboard, token, workspaceId, project, fetch, now }) {
  const steps = [];
  const done = (key) => ({ steps, ok: steps.length === 7 && steps.every((s) => s.ok), key });

  if (typeof token !== 'string' || token === '') {
    steps.push({ name: 'exercise', ok: false, detail: 'no internal token' });
    return done(null);
  }
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) {
    steps.push({ name: 'exercise', ok: false, detail: 'workspace id is not 64 lowercase hex characters' });
    return done(null);
  }
  if (typeof project !== 'string' || !PROJECT_KEY_RE.test(project)) {
    steps.push({ name: 'exercise', ok: false, detail: 'project key is not 1 to 10 capital letters' });
    return done(null);
  }

  const url = `${dashboard.replace(/\/+$/, '')}${JIRA_REQUEST_ROUTE}`;

  /** One call. Returns the parsed 2xx Jira body, or null after recording a failure. */
  async function send(name, method, path, body) {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: token },
        body: JSON.stringify(body === undefined ? { workspaceId, method, path } : { workspaceId, method, path, body }),
        redirect: 'manual',
      });
    } catch {
      steps.push({ name, ok: false, detail: 'dashboard unreachable' });
      return null;
    }
    const outer = await readJson(response);
    if (response.status !== 200) {
      steps.push({ name, ok: false, detail: `dashboard ${statusDetail(response.status, outer)}` });
      return null;
    }
    if (!isRecord(outer) || typeof outer.status !== 'number') {
      steps.push({ name, ok: false, detail: 'dashboard answer is not readable' });
      return null;
    }
    if (outer.status < 200 || outer.status >= 300) {
      steps.push({ name, ok: false, detail: `HTTP ${outer.status}` });
      return null;
    }
    return { status: outer.status, json: parseInner(outer.body) };
  }

  const record = (name, answer, extra) => steps.push({ name, ok: true, detail: `HTTP ${answer.status}${extra ? ` ${extra}` : ''}` });

  const myself = await send('GET /myself', 'GET', '/rest/api/3/myself');
  if (myself === null) return done(null);
  record('GET /myself', myself);

  const summary = `odk check ${new Date(now()).toISOString()}`;
  const created = await send('POST /issue', 'POST', '/rest/api/3/issue', {
    fields: { project: { key: project }, issuetype: { name: 'Task' }, summary },
  });
  if (created === null) return done(null);
  const key = isRecord(created.json) && typeof created.json.key === 'string' && ISSUE_KEY_RE.test(created.json.key) ? created.json.key : null;
  if (key === null) {
    steps.push({ name: 'POST /issue', ok: false, detail: `HTTP ${created.status} but no issue key in the answer` });
    return done(null);
  }
  record('POST /issue', created, key);

  const read = await send('GET /issue/{key}', 'GET', `/rest/api/3/issue/${key}`);
  if (read === null) return done(key);
  record('GET /issue/{key}', read);

  const comment = await send('POST /issue/{key}/comment', 'POST', `/rest/api/3/issue/${key}/comment`, {
    body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'odk check comment' }] }] },
  });
  if (comment === null) return done(key);
  record('POST /issue/{key}/comment', comment);

  const listed = await send('GET /issue/{key}/transitions', 'GET', `/rest/api/3/issue/${key}/transitions`);
  if (listed === null) return done(key);
  const first = isRecord(listed.json) && Array.isArray(listed.json.transitions) ? listed.json.transitions[0] : undefined;
  const transitionId = isRecord(first) && typeof first.id === 'string' && TRANSITION_ID_RE.test(first.id) ? first.id : null;
  if (transitionId === null) {
    steps.push({ name: 'GET /issue/{key}/transitions', ok: false, detail: `HTTP ${listed.status} but no transition listed` });
    return done(key);
  }
  record('GET /issue/{key}/transitions', listed, `first ${transitionId}`);

  const moved = await send('POST /issue/{key}/transitions', 'POST', `/rest/api/3/issue/${key}/transitions`, { transition: { id: transitionId } });
  if (moved === null) return done(key);
  record('POST /issue/{key}/transitions', moved);

  const linked = await send('POST /issue/{key}/remotelink', 'POST', `/rest/api/3/issue/${key}/remotelink`, {
    object: { url: REMOTE_LINK_URL, title: 'odk check link' },
  });
  if (linked === null) return done(key);
  record('POST /issue/{key}/remotelink', linked);

  return done(key);
}

/**
 * Finds secret-shaped text in an evidence file (NFR-1). Each finding names the pattern and its
 * 1-based line; the line's text is never returned. Runs of 40 or more `[A-Za-z0-9_-]` characters
 * are allowed only when they are all hex, because a jiraWorkspaceId is 64-character hex.
 * @returns {{ pattern: string, line: number }[]}
 */
export function scanText(text) {
  const findings = [];
  text.split('\n').forEach((lineText, index) => {
    const line = index + 1;
    if (JWT_RE.test(lineText)) findings.push({ pattern: 'jwt', line });
    for (const word of SCAN_WORDS) {
      if (lineText.includes(word)) findings.push({ pattern: word, line });
    }
    for (const run of lineText.match(LONG_RUN_RE) ?? []) {
      if (!HEX_RE.test(run)) {
        findings.push({ pattern: 'long-token-run', line });
        break;
      }
    }
  });
  return findings;
}
