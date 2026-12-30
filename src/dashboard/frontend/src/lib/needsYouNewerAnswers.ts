/**
 * An answer takes an item away at once (PAN-7283).
 *
 * The server's list can be older than what this page read since: after an answer, a card reads its own
 * feed again, and the event stream brings an agent's news. Those answers win until the next list. They
 * only take an item out, or bring its newer text (a question whose answer is on its way); a new item
 * always comes with the server's list.
 */
import { type NeedsYouDecision, type NeedsYouListItem, type PendingInputSubject, withoutSubjects } from '@overdeck/contracts';
import { MCP_OAUTH_APPROVALS_QUERY_KEY } from '../components/Settings/anywhere/anywhereApi';
import { BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTOR_NOTICES_QUERY_KEY } from '../components/Settings/anywhere/botsApi';
import { CHAT_PLACES_QUERY_KEY } from '../components/Settings/anywhere/integrationsApi';
import { GITHUB_APP_QUERY_KEY } from '../components/Settings/sections/githubAppApi';
import { AGENT_QUESTIONS_QUERY_KEY } from './agentQuestions';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from './backendRestartRecovery';
import { BUDGET_HOLDS_QUERY_KEY } from './budgetHolds';
import { DISK_ALERT_QUERY_KEY } from './diskAlert';
import { USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';

export interface OwnAnswers {
  subjects: readonly PendingInputSubject[];
  decisions: readonly NeedsYouDecision[];
  /** This page read that feed after it got the list. */
  isNewer(queryKey: readonly string[]): boolean;
  /** The event stream has told this page about the agent. */
  knowsAgent(id: string): boolean;
  /** Dismissed in this browser only. */
  dismissedDecisionIds: ReadonlySet<string>;
}

/** The feed a decision's own card reads again after an answer. */
function feedOf(decision: NeedsYouDecision): readonly string[] | null {
  if (decision.agentRequest) return ['agent-requests'];
  if (decision.agentQuestion) return AGENT_QUESTIONS_QUERY_KEY;
  if (decision.mcpSignIn) return MCP_OAUTH_APPROVALS_QUERY_KEY;
  if (decision.connectorRequest) return BOTS_ACCESS_REQUESTS_QUERY_KEY;
  if (decision.connectorNotice) return BOTS_CONNECTOR_NOTICES_QUERY_KEY;
  if (decision.chatPlace) return CHAT_PLACES_QUERY_KEY;
  if (decision.budgetHold) return BUDGET_HOLDS_QUERY_KEY;
  if (decision.usageLimitHold) return USAGE_LIMIT_HOLD_QUERY_KEY;
  if (decision.backendRestart) return BACKEND_RESTART_RECOVERY_QUERY_KEY;
  if (decision.diskAlert) return DISK_ALERT_QUERY_KEY;
  if (decision.githubApp) return GITHUB_APP_QUERY_KEY;
  return null;
}

export function withNewerAnswers(list: readonly NeedsYouListItem[], own: OwnAnswers): NeedsYouListItem[] {
  const waiting = new Set(own.subjects.map((subject) => `${subject.source}:${subject.agentId}`));
  const stillWaits = (subject: PendingInputSubject): boolean =>
    waiting.has(`${subject.source}:${subject.agentId}`)
    || (subject.source === 'conversation' ? !own.isNewer(['conv-ask-user-question']) : !own.knowsAgent(subject.agentId));
  return list.flatMap((item): NeedsYouListItem[] => {
    if (item.subjects) {
      const subjects = item.subjects.filter(stillWaits);
      return subjects.length > 0 ? [{ ...item, subjects }] : withoutSubjects(item);
    }
    if (!item.decision) return [item];
    if (own.dismissedDecisionIds.has(item.decision.id)) return [];
    const feed = feedOf(item.decision);
    if (!feed || !own.isNewer(feed)) return [item];
    const decision = own.decisions.find((candidate) => candidate.id === item.decision!.id);
    return decision ? [{ ...item, decision }] : [];
  });
}
