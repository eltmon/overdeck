/**
 * Machine-side Linear agent API for the Linear delegation handler (PAN-6147 WI-3, FR-4, D-5, D-12).
 *
 * Three calls, each made with the install's app token inside `tokens.withToken('linear', …)`:
 * - `postActivity` posts a `thought`, `response`, `error` or `elicitation` into an Agent Session
 *   (`agentActivityCreate`); an elicitation with options is a `select` signal.
 * - `issueDelegation` reads `issue(id:) { id delegate { id } }` and reports whether the issue's
 *   delegate is the install's app user (the delegate check of D-5: a mention starts nothing).
 * - `suggestRepositories` asks `issueRepositorySuggestions` to rank candidate repositories, so the
 *   project question lists the likeliest project first (D-12).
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
import type { IntegrationTokens } from './integration-tokens.js';
import { ProviderUnauthorizedError } from './integration-tokens.js';

export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
/** Every Linear call from the machine is aborted after this long. */
export const LINEAR_CALL_TIMEOUT_MS = 10_000;

export type LinearApiErrorCode = 'unavailable' | 'graphql';

/** Fixed messages only: never a token, a body or Linear's error text. */
export class LinearApiError extends Error {
  constructor(
    readonly code: LinearApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LinearApiError';
  }
}

export type LinearActivity =
  | { readonly type: 'thought' | 'response' | 'error'; readonly body: string }
  | {
      readonly type: 'elicitation';
      readonly body: string;
      readonly options?: readonly { readonly label: string; readonly value: string }[];
    };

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
}

export interface LinearAgentApi {
  postActivity(installationId: string, sessionId: string, activity: LinearActivity): Promise<void>;
  /** `issue(id: identifier) { id delegate { id } }`; delegated = delegate.id === token.appUserId. null when Linear has no such issue. */
  issueDelegation(installationId: string, identifier: string): Promise<LinearIssueDelegation | null>;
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
const ISSUE_DELEGATION = 'query IssueDelegation($id: String!) { issue(id: $id) { id delegate { id } } }';
const ISSUE_REPOSITORY_SUGGESTIONS =
  'query IssueRepositorySuggestions($issueId: String!, $agentSessionId: String!, $candidates: [CandidateRepositoryInput!]!) ' +
  '{ issueRepositorySuggestions(issueId: $issueId, agentSessionId: $agentSessionId, candidateRepositories: $candidates) ' +
  '{ suggestions { repositoryFullName hostname confidence } } }';

export function createLinearAgentApi(deps: LinearAgentApiDeps): LinearAgentApi {
  const fetchFn = deps.fetch ?? fetch;

  async function graphql(accessToken: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LINEAR_CALL_TIMEOUT_MS);
    let status: number;
    let text: string;
    try {
      const res = await fetchFn(LINEAR_GRAPHQL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
      status = res.status;
      // Read the body inside the timeout too, so a stalled body cannot hang the intake.
      text = await res.text();
    } catch {
      throw new LinearApiError('unavailable', controller.signal.aborted ? 'Linear did not answer in time' : 'Linear could not be reached');
    } finally {
      clearTimeout(timer);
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

  return {
    async postActivity(installationId, sessionId, activity) {
      const input: Record<string, unknown> = { agentSessionId: sessionId, content: { type: activity.type, body: activity.body } };
      if (activity.type === 'elicitation' && activity.options !== undefined && activity.options.length > 0) {
        input['signal'] = 'select';
        input['signalMetadata'] = { options: activity.options.map((option) => ({ label: option.label, value: option.value })) };
      }
      await deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await graphql(token.accessToken, AGENT_ACTIVITY_CREATE, { input });
        const result = data['agentActivityCreate'];
        if (!isRecord(result) || result['success'] !== true) throw new LinearApiError('graphql', 'Linear did not record the activity');
      });
    },

    issueDelegation(installationId, identifier) {
      return deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await graphql(token.accessToken, ISSUE_DELEGATION, { id: identifier });
        const issue = data['issue'];
        if (issue === null || issue === undefined) return null;
        if (!isRecord(issue) || typeof issue['id'] !== 'string' || issue['id'] === '') {
          throw new LinearApiError('unavailable', 'Linear answered a malformed issue');
        }
        const delegate = issue['delegate'];
        const delegateId = isRecord(delegate) && typeof delegate['id'] === 'string' ? delegate['id'] : null;
        return { issueUuid: issue['id'], delegatedToApp: delegateId !== null && delegateId === token.appUserId };
      });
    },

    suggestRepositories(installationId, input) {
      return deps.tokens.withToken('linear', installationId, async (token) => {
        const data = await graphql(token.accessToken, ISSUE_REPOSITORY_SUGGESTIONS, {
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
          const { repositoryFullName, hostname, confidence } = entry;
          if (typeof repositoryFullName !== 'string' || typeof hostname !== 'string') continue;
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
