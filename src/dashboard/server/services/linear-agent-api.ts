/**
 * Machine-side Linear agent API for the Linear delegation handler (PAN-6147 WI-3, FR-4, D-5, D-12)
 * and the Agent Session mirror (PAN-6148 WI-1, FR-1, FR-4, FR-5).
 *
 * Four calls, each made with the install's app token inside `tokens.withToken('linear', …)`:
 * - `postActivity` posts a `thought`, `action`, `response`, `error` or `elicitation` into an Agent
 *   Session (`agentActivityCreate`); an elicitation with options is a `select` signal. A thought or
 *   an action may be `ephemeral`, so Linear replaces it with the next activity (PAN-6148). `passing` makes a
 *   thought of the normal course: Linear wants a sign of life, and nobody has to read it later (PAN-8484). Every
 *   `body` gets its single line breaks marked (`keepLineBreaks`, PAN-8221).
 * - `updateSession` sets the session's plan or adds external URLs such as the pull request
 *   (`agentSessionUpdate`, PAN-6148). Linear replaces the whole plan on every update.
 * - `issueDelegation` reads `issue(id:) { id delegate { id } labels }` and reports whether the issue's
 *   delegate is the install's app user (the delegate check of D-5: a mention starts nothing).
 * - `suggestRepositories` asks `issueRepositorySuggestions` to rank candidate repositories, so the
 *   project question lists the likeliest project first (D-12).
 * - `listLinearMembers` (PAN-6528 WI-3) pages through the workspace's active users for the
 *   allowlist member picker; it shares `linearGraphql` and the failure kinds below.
 *
 * Failure kinds: a 401 throws `ProviderUnauthorizedError`, so `withToken` retries once with a fresh
 * token. A network error, the 10 s timeout, a non-200 status, a body that is not JSON or has no
 * `data` reject `LinearApiError('unavailable')`, which the handler treats as transient (D-4). A
 * non-empty `errors` array, or a mutation that reports no success, rejects
 * `LinearApiError('graphql')`, which is permanent.
 *
 * The timeout is an AbortController aborted by `setTimeout` and cleared in `finally`, so fake timers
 * drive it in tests (`AbortSignal.timeout` ignores them). No error message carries a token, a
 * response body or Linear's own error text (D-17). The connect Worker's client
 * (`services/connect/src/integrations/linear-api.ts`) is the pattern; the machine cannot import it.
 */
import { outboundCall } from '../../../lib/network/outbound.js';
import { isLinearMutation, LINEAR_GRAPHQL_URL } from '../../../lib/tracker/linear-client.js';
import { RequestTimeLimitError, withRequestLimit } from '../../../lib/time-limit.js';
import { keepLineBreaks } from './answer-line-breaks.js';
import { IntegrationRequestError } from './integration-requests.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { ProviderUnauthorizedError } from './integration-tokens.js';

/** Every Linear call from the machine is aborted after this long. */
export const LINEAR_CALL_TIMEOUT_MS = 10_000;

export type LinearApiErrorCode = 'unavailable' | 'graphql';

/** Fixed messages only: never a token, a body or Linear's error text. */
export class LinearApiError extends Error {
  constructor(
    readonly code: LinearApiErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LinearApiError';
  }
}

/** D-4: a Linear or directory failure that a later redelivery may not meet. */
export function isTransient(error: unknown): boolean {
  if (error instanceof LinearApiError) return error.code === 'unavailable';
  if (error instanceof IntegrationRequestError) return error.code === 'offline' || error.code === 'timeout' || error.code === 'upstream_unavailable';
  return false;
}

export type LinearActivity =
  | { readonly type: 'thought'; readonly body: string; readonly ephemeral?: boolean }
  | { readonly type: 'response' | 'error'; readonly body: string }
  | {
      readonly type: 'action';
      readonly action: string;
      readonly parameter: string;
      readonly result?: string;
      readonly ephemeral?: boolean;
    }
  | {
      readonly type: 'elicitation';
      readonly body: string;
      readonly options?: readonly { readonly label: string; readonly value: string }[];
    };

/** A thought that the next activity replaces. */
export const passing = (body: string): LinearActivity => ({ type: 'thought', body, ephemeral: true });

/** One step of a session plan (PAN-6148 D-8). Linear replaces the whole array on every update. */
export interface LinearPlanStep {
  readonly content: string;
  readonly status: 'pending' | 'inProgress' | 'completed' | 'canceled';
}

export interface LinearExternalUrl {
  readonly label: string;
  readonly url: string;
}

/** The fields `updateSession` sends; an absent field is left out of the mutation input. */
export interface LinearSessionUpdate {
  readonly plan?: readonly LinearPlanStep[];
  readonly addedExternalUrls?: readonly LinearExternalUrl[];
}

export interface RepositoryCandidate {
  readonly hostname: string;
  readonly repositoryFullName: string;
}

export interface RepositorySuggestion extends RepositoryCandidate {
  readonly confidence: number | null;
}

export interface LinearIssueDelegation {
  readonly issueUuid: string;
  readonly delegatedToApp: boolean;
  /** The names of its labels; absent when it has none. */
  readonly labels?: readonly string[];
}

export interface LinearAgentApi {
  /** With `id`, a UUID, Linear keeps the activity under it, so that `hasActivity` can look for it (PAN-8194). */
  postActivity(installationId: string, sessionId: string, activity: LinearActivity, id?: string): Promise<void>;
  hasActivity(installationId: string, id: string): Promise<boolean>;
  /** `agentSessionUpdate(id:, input:)` with only the present fields of `update`. */
  updateSession(installationId: string, sessionId: string, update: LinearSessionUpdate): Promise<void>;
  /** `issue(id: identifier) { id delegate { id } }`; delegated = delegate.id === token.appUserId. null when Linear has no such issue. */
  issueDelegation(installationId: string, identifier: string): Promise<LinearIssueDelegation | null>;
  /** The text of the comment or prompt that a command came from, as Linear has it now; null when it was deleted (PAN-7881). */
  readPrompt(installationId: string, from: { readonly sessionId: string } | { readonly activityId: string }): Promise<string | null>;
  suggestRepositories(
    installationId: string,
    input: { readonly issueUuid: string; readonly sessionId: string; readonly candidates: readonly RepositoryCandidate[] },
  ): Promise<readonly RepositorySuggestion[]>;
}

export interface LinearAgentApiDeps {
  readonly tokens: Pick<IntegrationTokens, 'withToken'>;
  readonly fetch?: typeof fetch;
}

const AGENT_ACTIVITY_CREATE =
  'mutation AgentActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }';
const AGENT_SESSION_UPDATE =
  'mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }';
const ISSUE_DELEGATION = 'query IssueDelegation($id: String!) { issue(id: $id) { id delegate { id } labels { nodes { name } } } }';
const AGENT_ACTIVITY = 'query AgentActivity($id: ID!) { agentActivities(filter: { id: { eq: $id } }, first: 1) { nodes { id } } }';
const SESSION_COMMENT = 'query SessionComment($id: String!) { agentSession(id: $id) { id comment { body archivedAt } } }';
const PROMPT_COMMENT = 'query PromptComment($id: String!) { agentActivity(id: $id) { id sourceComment { body archivedAt } content { ... on AgentActivityPromptContent { body } } } }';
const ISSUE_REPOSITORY_SUGGESTIONS =
  'query IssueRepositorySuggestions($issueId: String!, $agentSessionId: String!, $candidates: [CandidateRepository!]!) ' +
  '{ issueRepositorySuggestions(issueId: $issueId, agentSessionId: $agentSessionId, candidateRepositories: $candidates) ' +
  '{ suggestions { repositoryFullName hostname confidence } } }';

/**
 * One Linear GraphQL call with the install's access token (PAN-6528 WI-3 moved it to module level so
 * the member list shares it). Failure kinds are those of the module header.
 */
export async function linearGraphql(
  fetchFn: typeof fetch,
  accessToken: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let status: number;
  let text: string;
  try {
    // The body is read inside the limit too, so a stalled body cannot hang the intake.
    ({ status, text } = await withRequestLimit('Linear GraphQL', LINEAR_CALL_TIMEOUT_MS, (signal) => outboundCall(LINEAR_GRAPHQL_URL, { signal, write: isLinearMutation(query) }, async () => {
      const res = await fetchFn(LINEAR_GRAPHQL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ query, variables }),
        signal,
      });
      return { status: res.status, text: await res.text() };
    })));
  } catch (error) {
    throw new LinearApiError('unavailable', error instanceof RequestTimeLimitError ? 'Linear did not answer in time' : 'Linear could not be reached', { cause: error });
  }
  if (status === 401) throw new ProviderUnauthorizedError('Linear refused the integration access token');
  if (status !== 200) throw new LinearApiError('unavailable', `Linear answered HTTP ${status}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new LinearApiError('unavailable', 'Linear answered a body that is not JSON');
  }
  if (!isRecord(body)) throw new LinearApiError('unavailable', 'Linear answered a malformed body');
  if (Array.isArray(body['errors']) && body['errors'].length > 0) throw new LinearApiError('graphql', 'Linear rejected the request');
  if (!isRecord(body['data'])) throw new LinearApiError('unavailable', 'Linear answered no data');
  return body['data'];
}

export function createLinearAgentApi(deps: LinearAgentApiDeps): LinearAgentApi {
  const fetchFn = deps.fetch ?? fetch;

  return {
    async postActivity(installationId, sessionId, activity, id) {
      const content =
        activity.type === 'action'
          ? {
              type: 'action',
              action: activity.action,
              parameter: activity.parameter,
              ...(activity.result !== undefined ? { result: activity.result } : {}),
            }
          : { type: activity.type, body: keepLineBreaks(activity.body) };
      const input: Record<string, unknown> = { agentSessionId: sessionId, content, ...(id === undefined ? {} : { id }) };
      if ((activity.type === 'thought' || activity.type === 'action') && activity.ephemeral === true) input['ephemeral'] = true;
      if (activity.type === 'elicitation' && activity.options !== undefined && activity.options.length > 0) {
        input['signal'] = 'select';
        input['signalMetadata'] = { options: activity.options.map((option) => ({ label: option.label, value: option.value })) };
      }
      await deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await linearGraphql(fetchFn, token.accessToken, AGENT_ACTIVITY_CREATE, { input });
        const result = data['agentActivityCreate'];
        if (!isRecord(result) || result['success'] !== true) throw new LinearApiError('graphql', 'Linear did not record the activity');
      });
    },

    hasActivity: (installationId, id) => deps.tokens.withToken('linear', installationId, async (token) => {
      const found = (await linearGraphql(fetchFn, token.accessToken, AGENT_ACTIVITY, { id }))['agentActivities'];
      if (!isRecord(found) || !Array.isArray(found['nodes'])) throw new LinearApiError('unavailable', 'Linear answered no list of activities');
      return found['nodes'].length > 0;
    }),

    async updateSession(installationId, sessionId, update) {
      const input: Record<string, unknown> = {};
      if (update.plan !== undefined) input['plan'] = update.plan.map((step) => ({ content: step.content, status: step.status }));
      if (update.addedExternalUrls !== undefined) {
        input['addedExternalUrls'] = update.addedExternalUrls.map((link) => ({ label: link.label, url: link.url }));
      }
      await deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await linearGraphql(fetchFn, token.accessToken, AGENT_SESSION_UPDATE, { id: sessionId, input });
        const result = data['agentSessionUpdate'];
        if (!isRecord(result) || result['success'] !== true) throw new LinearApiError('graphql', 'Linear did not update the session');
      });
    },

    issueDelegation(installationId, identifier) {
      return deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await linearGraphql(fetchFn, token.accessToken, ISSUE_DELEGATION, { id: identifier });
        const issue = data['issue'];
        if (issue === null || issue === undefined) return null;
        if (!isRecord(issue) || typeof issue['id'] !== 'string' || issue['id'] === '') {
          throw new LinearApiError('unavailable', 'Linear answered a malformed issue');
        }
        const delegate = issue['delegate'];
        const delegateId = isRecord(delegate) && typeof delegate['id'] === 'string' ? delegate['id'] : null;
        const nodes = isRecord(issue['labels']) ? issue['labels']['nodes'] : null;
        const labels = (Array.isArray(nodes) ? nodes as unknown[] : []).flatMap((label) => (isRecord(label) && typeof label['name'] === 'string' ? [label['name']] : []));
        return { issueUuid: issue['id'], delegatedToApp: delegateId !== null && delegateId === token.appUserId, ...(labels.length === 0 ? {} : { labels }) };
      });
    },

    readPrompt(installationId, from) {
      return deps.tokens.withToken('linear', installationId, async (token) => {
        const [query, id, field] = 'sessionId' in from ? [SESSION_COMMENT, from.sessionId, 'agentSession'] : [PROMPT_COMMENT, from.activityId, 'agentActivity'];
        const found = (await linearGraphql(fetchFn, token.accessToken, query, { id }))[field];
        if (!isRecord(found)) throw new LinearApiError('unavailable', 'Linear answered no prompt');
        const comment = found['comment'] ?? found['sourceComment'];
        if (isRecord(comment)) return typeof comment['body'] === 'string' && !comment['archivedAt'] ? comment['body'] : null;
        // A prompt typed in the session has no comment of its own.
        const content = found['content'];
        return isRecord(content) && typeof content['body'] === 'string' ? content['body'] : null;
      });
    },

    suggestRepositories(installationId, input) {
      return deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await linearGraphql(fetchFn, token.accessToken, ISSUE_REPOSITORY_SUGGESTIONS, {
          issueId: input.issueUuid,
          agentSessionId: input.sessionId,
          candidates: input.candidates.map((candidate) => ({ hostname: candidate.hostname, repositoryFullName: candidate.repositoryFullName })),
        });
        const result = data['issueRepositorySuggestions'];
        const suggestions = isRecord(result) ? result['suggestions'] : undefined;
        if (!Array.isArray(suggestions)) throw new LinearApiError('unavailable', 'Linear answered malformed suggestions');
        const out: RepositorySuggestion[] = [];
        for (const entry of suggestions) {
          if (!isRecord(entry)) continue;
          const { repositoryFullName, confidence } = entry;
          if (typeof repositoryFullName !== 'string') continue;
          // Linear may answer hostname: null; take the host from the candidate we sent, never a guess.
          const hostname =
            typeof entry['hostname'] === 'string'
              ? entry['hostname']
              : input.candidates.find((candidate) => candidate.repositoryFullName === repositoryFullName)?.hostname;
          if (hostname === undefined) continue;
          out.push({
            repositoryFullName,
            hostname,
            confidence: typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : null,
          });
        }
        return out;
      });
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const LINEAR_MEMBERS_PAGE_SIZE = 100;
export const LINEAR_MEMBERS_MAX_PAGES = 10;
/** The Worker's integration user id rule (`services/connect/src/protocol.ts` `INTEGRATION_ID_RE`). */
export const INTEGRATION_USER_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
/** The Worker's name limit (`MAX_INTEGRATION_NAME_CHARS`). */
export const INTEGRATION_NAME_MAX_CHARS = 128;
/** The Worker's control-character rule (`CONTROL_CHARS`), global for removal. */
const CONTROL_CHARS_G = /[\u0000-\u001f\u007f-\u009f]/g;

const LINEAR_MEMBERS =
  `query Members($after: String) { users(first: ${LINEAR_MEMBERS_PAGE_SIZE}, after: $after, includeDisabled: false) ` +
  '{ nodes { id name displayName active } pageInfo { hasNextPage endCursor } } }';

export interface LinearMember {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
}

/** D-8: control characters removed, trimmed, cut to 128 characters; '' for anything but text. */
export function memberText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_G, '').trim().slice(0, INTEGRATION_NAME_MAX_CHARS);
}

/** D-8: null for a node that cannot be allowlisted (inactive, bad id, no usable name). */
function memberOf(node: unknown): LinearMember | null {
  if (!isRecord(node) || node['active'] !== true) return null;
  const id = node['id'];
  if (typeof id !== 'string' || !INTEGRATION_USER_ID_RE.test(id)) return null;
  const displayName = memberText(node['displayName']);
  const name = memberText(node['name']) || displayName;
  if (name === '') return null;
  return { id, name, displayName: displayName || name };
}

/**
 * PAN-6528 WI-3 (FR-3, D-7, D-8): the Linear workspace's active members, through one
 * `withToken('linear', installationId, …)` call per page. Follows `endCursor` for at most
 * `LINEAR_MEMBERS_MAX_PAGES` pages; `truncated` when the last page read still had a next page.
 * The live shape with an app-actor token is checked in PAN-6150; tests use a recorded fixture.
 */
export async function listLinearMembers(
  deps: LinearAgentApiDeps,
  installationId: string,
): Promise<{ readonly members: readonly LinearMember[]; readonly truncated: boolean }> {
  const fetchFn = deps.fetch ?? fetch;
  const members: LinearMember[] = [];
  let after: string | null = null;
  let truncated = false;
  for (let page = 1; page <= LINEAR_MEMBERS_MAX_PAGES; page += 1) {
    const variables: Record<string, unknown> = { after };
    const data = await deps.tokens.withToken('linear', installationId, (token) => linearGraphql(fetchFn, token.accessToken, LINEAR_MEMBERS, variables));
    const users = data['users'];
    const nodes = isRecord(users) ? users['nodes'] : undefined;
    if (!Array.isArray(nodes)) throw new LinearApiError('unavailable', 'Linear answered a malformed member list');
    for (const node of nodes) {
      const member = memberOf(node);
      if (member) members.push(member);
    }
    const pageInfo = isRecord(users) ? users['pageInfo'] : undefined;
    const hasNextPage = isRecord(pageInfo) && pageInfo['hasNextPage'] === true;
    const endCursor = isRecord(pageInfo) ? pageInfo['endCursor'] : undefined;
    if (!hasNextPage) break;
    if (page === LINEAR_MEMBERS_MAX_PAGES || typeof endCursor !== 'string' || endCursor === '') {
      truncated = true;
      break;
    }
    after = endCursor;
  }
  members.sort((a, b) => a.name.localeCompare(b.name));
  return { members, truncated };
}
