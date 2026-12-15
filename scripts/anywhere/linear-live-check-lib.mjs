// linear-live-check-lib.mjs — pure logic for the Linear agent live check (PAN-6150 WI-2).
//
// Every I/O is injected: `fetch` and `now` come from the caller, so the unit tests run with no
// network and no real timers. The CLI is scripts/anywhere/linear-live-check.mjs.
//
// Rules this module keeps (PAN-6150 NFR-1, NFR-3):
//   - It sends only the requests listed below, once each, and never retries a refused request.
//   - A missing input is a named failure, never a pass.
//   - A step's detail holds HTTP statuses and the Worker's own error codes only. Response text is
//     never echoed, so a token in a response body cannot reach the output.
//   - sessionTimeline returns ids, types and timestamps, never an activity's content body.
import { createHmac } from 'node:crypto';

export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
export const STALE_OFFSET_MS = 61_000;

/** Error codes the connect Worker answers with. Anything else is reported by status only. */
const KNOWN_ERROR_CODES = new Set([
  'linear_not_configured',
  'bad_signature',
  'stale',
  'bad_json',
  'bad_request',
  'too_large',
  'rate_limited',
  'not_found',
]);

const SCAN_PATTERNS = [
  'lin_oauth_',
  'lin_api_',
  'Bearer ',
  '"accessToken"',
  '"refreshToken"',
  '"agentActivity"',
  '"previousComments"',
  '"promptContext"',
  'client_secret',
  '-----BEGIN',
];

const SESSION_TIMELINE_QUERY =
  'query($id:String!){ agentSession(id:$id){ id createdAt activities(first:50){ nodes{ id createdAt content{ __typename } } } } }';
const IC1_QUERY = 'query($identifier:String!){ issue(id:$identifier){ id delegate{ id } } }';
const IC2_QUERY =
  'query($issueId:String!,$candidates:[CandidateRepository!]!){ issueRepositorySuggestions(issueId:$issueId, candidateRepositories:$candidates){ suggestions{ repositoryFullName hostname confidence } } }';

/** The one candidate the IC-2 probe sends; Linear only ranks it, so any well-formed pair works. */
export const PROBE_CANDIDATE = { hostname: 'gitlab.com', repositoryFullName: 'overdeck/overdeck-linear-check' };

/** Hex HMAC-SHA256 of the raw body, the value Linear puts in `Linear-Signature`. */
export function signWebhook(secret, bodyText) {
  return createHmac('sha256', secret).update(bodyText).digest('hex');
}

async function readJson(response) {
  const text = await response.text();
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function errorCode(body) {
  const code = body === null ? undefined : body.error;
  return typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : null;
}

function statusDetail(status, body) {
  const code = errorCode(body);
  return code === null ? `HTTP ${status}` : `HTTP ${status} ${code}`;
}

/**
 * Checks the deployed Worker's Linear configuration and its webhook refusals (E-AC-7).
 * Four requests with a webhook secret, three without; each step runs once.
 * @returns {Promise<{ steps: { name: string, ok: boolean, detail: string }[], ok: boolean }>}
 */
export async function checkHealth({ connect, fetch, now, webhookSecret }) {
  const base = connect.replace(/\/+$/, '');
  const steps = [];

  async function step(name, run) {
    try {
      steps.push({ name, ...(await run()) });
    } catch {
      steps.push({ name, ok: false, detail: 'unreachable' });
    }
  }

  await step('healthz', async () => {
    const response = await fetch(`${base}/healthz`);
    const body = await readJson(response);
    if (response.status === 503 || (body !== null && body.linear === false)) {
      return { ok: false, detail: 'linear_not_configured' };
    }
    if (response.status !== 200 || body === null) return { ok: false, detail: statusDetail(response.status, body) };
    if (body.linear !== true) return { ok: false, detail: 'linear missing from healthz' };
    return { ok: true, detail: 'HTTP 200 linear true' };
  });

  await step('install-unconfigured', async () => {
    const response = await fetch(`${base}/i/linear/install`);
    const body = await readJson(response);
    return { ok: response.status === 400, detail: statusDetail(response.status, body) };
  });

  const webhookUrl = `${base}/i/linear/webhook`;

  await step('webhook-bad-signature', async () => {
    const bodyText = JSON.stringify({ type: 'livecheck', webhookTimestamp: now() });
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Linear-Signature': '0'.repeat(64) },
      body: bodyText,
    });
    const body = await readJson(response);
    return { ok: response.status === 401, detail: statusDetail(response.status, body) };
  });

  if (typeof webhookSecret !== 'string' || webhookSecret === '') {
    steps.push({ name: 'webhook-stale', ok: false, detail: 'no webhook secret' });
  } else {
    await step('webhook-stale', async () => {
      const bodyText = JSON.stringify({ type: 'livecheck', webhookTimestamp: now() - STALE_OFFSET_MS });
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Linear-Signature': signWebhook(webhookSecret, bodyText) },
        body: bodyText,
      });
      const body = await readJson(response);
      return { ok: response.status === 401 && errorCode(body) === 'stale', detail: statusDetail(response.status, body) };
    });
  }

  return { steps, ok: steps.every((s) => s.ok) };
}

async function linearQuery({ apiKey, fetch, query, variables }) {
  const response = await fetch(LINEAR_GRAPHQL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: apiKey },
    body: JSON.stringify({ query, variables }),
  });
  const body = await readJson(response);
  const errors = Array.isArray(body?.errors)
    ? body.errors.map((e) => (e !== null && typeof e === 'object' && typeof e.message === 'string' ? e.message : 'unnamed error'))
    : [];
  if (body === null && errors.length === 0) errors.push(`HTTP ${response.status}, not JSON`);
  else if (response.status !== 200 && errors.length === 0) errors.push(`HTTP ${response.status}`);
  const data = body !== null && body.data !== null && typeof body.data === 'object' ? body.data : null;
  return { data, errors };
}

/**
 * Reads a session's timeline with a personal API key of the test workspace (E-AC-1, E-AC-2).
 * Throws an Error naming the failure; never returns content bodies.
 */
export async function sessionTimeline({ sessionId, apiKey, fetch }) {
  const { data, errors } = await linearQuery({ apiKey, fetch, query: SESSION_TIMELINE_QUERY, variables: { id: sessionId } });
  if (errors.length > 0) throw new Error(errors.join('; '));
  const session = data?.agentSession;
  if (session === null || typeof session !== 'object' || typeof session.createdAt !== 'string') {
    throw new Error('Linear answered no session');
  }
  const nodes = Array.isArray(session.activities?.nodes) ? session.activities.nodes : [];
  const activities = nodes
    .filter((n) => n !== null && typeof n === 'object' && typeof n.id === 'string' && typeof n.createdAt === 'string')
    .map((n) => ({
      id: n.id,
      type: typeof n.content?.__typename === 'string' ? n.content.__typename : 'unknown',
      createdAt: n.createdAt,
    }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  // A prompt activity is the user's own message, created with the session; the delay that E-AC-1
  // bounds is to the first activity the agent posts.
  const firstAgent = activities.find((a) => a.type !== 'AgentActivityPromptContent');
  const firstActivityMs = firstAgent === undefined ? null : Date.parse(firstAgent.createdAt) - Date.parse(session.createdAt);
  return { sessionId: typeof session.id === 'string' ? session.id : sessionId, createdAt: session.createdAt, activities, firstActivityMs };
}

/**
 * Runs the IC-1 delegate query and the IC-2 repository-suggestions query once each.
 * IC-2 uses `issueUuid`, or the id IC-1 returned when it is absent.
 */
export async function probeQueries({ apiKey, fetch, identifier, issueUuid }) {
  const ic1Answer = await linearQuery({ apiKey, fetch, query: IC1_QUERY, variables: { identifier } });
  const issue = ic1Answer.data?.issue;
  const issueId = issue !== null && typeof issue === 'object' && typeof issue.id === 'string' ? issue.id : null;
  const ic1 = {
    ok: ic1Answer.errors.length === 0 && issueId !== null,
    errors: ic1Answer.errors,
    delegateNull: issueId === null ? null : issue.delegate === null || issue.delegate === undefined,
  };

  const uuid = issueUuid ?? issueId;
  if (uuid === null || uuid === undefined) {
    return { ic1, ic2: { ok: false, errors: ['no issue uuid'], suggestions: null } };
  }
  const ic2Answer = await linearQuery({
    apiKey,
    fetch,
    query: IC2_QUERY,
    variables: { issueId: uuid, candidates: [PROBE_CANDIDATE] },
  });
  const suggestions = ic2Answer.data?.issueRepositorySuggestions?.suggestions;
  const ic2 = {
    ok: ic2Answer.errors.length === 0 && Array.isArray(suggestions),
    errors: ic2Answer.errors,
    suggestions: Array.isArray(suggestions) ? suggestions.length : null,
  };
  return { ic1, ic2 };
}

/**
 * Finds secrets and webhook-body fields in a captured log or evidence file (E-AC-7, NFR-3).
 * Each finding names the pattern and its 1-based line; the line's text is never returned.
 * @returns {{ pattern: string, line: number }[]}
 */
export function scanText(text) {
  const findings = [];
  text.split('\n').forEach((lineText, index) => {
    for (const pattern of SCAN_PATTERNS) {
      if (lineText.includes(pattern)) findings.push({ pattern, line: index + 1 });
    }
  });
  return findings;
}
