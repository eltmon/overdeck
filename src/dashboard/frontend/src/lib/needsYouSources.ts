/**
 * The sources of the page's own "Needs you" list, and which of them have not answered once (PAN-7795).
 *
 * A source without an answer looks like an empty one to the list, so the number is shown only when this
 * table is through. A new source of the list needs a row here too.
 */
import type { QueryClient } from '@tanstack/react-query';
import { MCP_OAUTH_APPROVALS_QUERY_KEY, ANYWHERE_STATUS_QUERY_KEY, type loadAnywhereStatus } from '../components/Settings/anywhere/anywhereApi';
import { BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTOR_NOTICES_QUERY_KEY } from '../components/Settings/anywhere/botsApi';
import { CHAT_PLACES_QUERY_KEY } from '../components/Settings/anywhere/integrationsApi';
import { GITHUB_APP_QUERY_KEY } from '../components/Settings/sections/githubAppApi';
import { ACTIVITY_FEED_QUERY_KEY } from './activityFeedLoad';
import { useAgentPendingInputGate } from './agentPendingInputGate';
import { AGENT_QUESTIONS_QUERY_KEY } from './agentQuestions';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from './backendRestartRecovery';
import { BUDGET_HOLDS_QUERY_KEY } from './budgetHolds';
import { DISK_ALERT_QUERY_KEY } from './diskAlert';
import { FLYWHEEL_STATUS_QUERY_KEY } from './flywheelApi';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from './harnessAutoUpdate';
import { USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';
import { CONNECTION_BREAKS_QUERY_KEY } from './useConnectionBreak';
import type { WatchedBody } from './useWatchedAnswers';

/** The answer of `GET /api/needs-you/feeds`, which `NeedsYouSync` reads. */
export const NEEDS_YOU_FEEDS_QUERY_KEY = ['needs-you-feeds'] as const;

/** Failed after `errors` failed reads: where the boot bundle asks first, its error only sends the reader to the feed's own route. */
interface Source { queryKey: readonly string[]; name: string; errors: 1 | 2 }

const SOURCES: readonly Source[] = [
  { queryKey: ACTIVITY_FEED_QUERY_KEY, name: 'the activity feed', errors: 1 },
  { queryKey: ['conv-ask-user-question'], name: 'conversations', errors: 2 },
  { queryKey: ['agent-requests'], name: 'agent requests', errors: 2 },
  { queryKey: AGENT_QUESTIONS_QUERY_KEY, name: 'questions', errors: 2 },
  { queryKey: ['fleet-needs-you'], name: 'linked machines', errors: 2 },
  { queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY, name: 'stopped sessions', errors: 2 },
  { queryKey: USAGE_LIMIT_HOLD_QUERY_KEY, name: 'usage limits', errors: 2 },
  { queryKey: CONNECTION_BREAKS_QUERY_KEY, name: 'broken connections', errors: 2 },
  { queryKey: DISK_ALERT_QUERY_KEY, name: 'the disk check', errors: 2 },
  { queryKey: HARNESS_AUTO_UPDATE_QUERY_KEY, name: 'coding agent updates', errors: 2 },
  { queryKey: GITHUB_APP_QUERY_KEY, name: 'the GitHub App', errors: 1 },
  { queryKey: FLYWHEEL_STATUS_QUERY_KEY, name: 'the Flywheel', errors: 1 },
];
const VIEWER: Source = { queryKey: ANYWHERE_STATUS_QUERY_KEY, name: 'sign-ins and bots', errors: 1 };
/** Read only for a root viewer (`useDecisions`). */
const ROOT_SOURCES: readonly Source[] = [
  { queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY, name: 'sign-ins and bots', errors: 2 },
  { queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY, name: 'sign-ins and bots', errors: 2 },
  { queryKey: BOTS_CONNECTOR_NOTICES_QUERY_KEY, name: 'sign-ins and bots', errors: 2 },
  { queryKey: CHAT_PLACES_QUERY_KEY, name: 'Slack and Google Chat', errors: 2 },
  { queryKey: BUDGET_HOLDS_QUERY_KEY, name: 'budgets', errors: 2 },
];

function rootSources(client: QueryClient): readonly Source[] {
  // The server leaves these feeds out for a viewer that may not read them; a phone may not even ask who it is.
  const answer = client.getQueryData<WatchedBody>(NEEDS_YOU_FEEDS_QUERY_KEY);
  if (answer && !('mcpSignIns' in answer.feeds) && !answer.unanswered?.includes('mcpSignIns')) return [];
  const kind = client.getQueryData<Awaited<ReturnType<typeof loadAnywhereStatus>>>(ANYWHERE_STATUS_QUERY_KEY)?.viewer?.kind;
  return kind === 'root-session' || kind === 'internal-token' ? [VIEWER, ...ROOT_SOURCES] : [VIEWER];
}

/** The names of the sources that have not answered once: still being read, or failed. Both empty: all have. */
export function missingSources(client: QueryClient): { reading: string[]; failed: string[] } {
  // The agents and issues come with the event stream, not with a query. It never fails; it stays away.
  const reading = new Set<string>(useAgentPendingInputGate.getState().held === null ? [] : ['agents and issues']);
  const failed = new Set<string>();
  for (const { queryKey, name, errors } of [...SOURCES, ...rootSources(client)]) {
    const state = client.getQueryState(queryKey);
    if (state?.data !== undefined) continue;
    // Not `status`: a new try sets it back to `pending`.
    ((state?.errorUpdateCount ?? 0) >= errors ? failed : reading).add(name);
  }
  return { reading: [...reading], failed: [...failed].filter((name) => !reading.has(name)) };
}
