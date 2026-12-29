/** PAN-7795: which sources of "Needs you" have not answered once. */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANYWHERE_STATUS_QUERY_KEY, MCP_OAUTH_APPROVALS_QUERY_KEY } from '../../components/Settings/anywhere/anywhereApi';
import { CHAT_PLACES_QUERY_KEY } from '../../components/Settings/anywhere/integrationsApi';
import { NOTHING_SETTLED, settleAgentPendingInput, useAgentPendingInputGate } from '../agentPendingInputGate';
import { AGENT_QUESTIONS_QUERY_KEY } from '../agentQuestions';
import { BUDGET_HOLDS_QUERY_KEY } from '../budgetHolds';
import { missingSources, NEEDS_YOU_FEEDS_QUERY_KEY } from '../needsYouSources';

const EVERYONES = [
  'activity-feed', 'conv-ask-user-question', 'agent-requests', 'agent-questions', 'fleet-needs-you', 'backend-restart-recovery',
  'usage-limit-hold', 'connection-breaks', 'disk-alert', 'harness-auto-update', 'github-app',
].map((key) => [key]);

let client: QueryClient;
const answer = (...keys: ReadonlyArray<readonly string[]>) => keys.forEach((key) => client.setQueryData(key, []));
const viewer = (kind: string) => client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { viewer: { kind } });
const fail = (queryKey: readonly string[]) => client.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error('no')), retry: false }).catch(() => {});

describe('missingSources', () => {
  beforeEach(() => {
    client = new QueryClient();
    settleAgentPendingInput();
    answer(...EVERYONES, ['flywheel', 'status']);
    viewer('device');
  });
  afterEach(() => {
    client.clear();
    useAgentPendingInputGate.setState({ held: NOTHING_SETTLED });
  });

  it('is empty when all have answered; a paired device has no sign-ins and budgets', () => {
    expect(missingSources(client)).toEqual({ reading: [], failed: [] });
  });

  it('waits for the agents of the event stream, which never count as failed', () => {
    useAgentPendingInputGate.setState({ held: NOTHING_SETTLED });
    expect(missingSources(client)).toEqual({ reading: ['agents and issues'], failed: [] });
  });

  it('does not take the error of the boot bundle for a failure, but the second one, also during the next try', async () => {
    client.removeQueries({ queryKey: AGENT_QUESTIONS_QUERY_KEY });
    await fail(AGENT_QUESTIONS_QUERY_KEY);
    expect(missingSources(client)).toEqual({ reading: ['questions'], failed: [] });
    await fail(AGENT_QUESTIONS_QUERY_KEY);
    expect(missingSources(client)).toEqual({ reading: [], failed: ['questions'] });
    void client.fetchQuery({ queryKey: AGENT_QUESTIONS_QUERY_KEY, queryFn: () => new Promise(() => {}) }).catch(() => {});
    expect(client.getQueryState(AGENT_QUESTIONS_QUERY_KEY)?.status).toBe('pending');
    expect(missingSources(client)).toEqual({ reading: [], failed: ['questions'] });
  });

  it('counts a source that answered once, whatever fails later', async () => {
    await fail(['github-app']);
    expect(missingSources(client)).toEqual({ reading: [], failed: [] });
  });

  it('names the sign-ins of a root viewer once', async () => {
    viewer('root-session');
    expect(missingSources(client)).toEqual({ reading: ['sign-ins and bots', 'Slack and Google Chat', 'budgets'], failed: [] });
    answer(CHAT_PLACES_QUERY_KEY, BUDGET_HOLDS_QUERY_KEY);
    await fail(MCP_OAUTH_APPROVALS_QUERY_KEY);
    await fail(MCP_OAUTH_APPROVALS_QUERY_KEY);
    expect(missingSources(client)).toEqual({ reading: ['sign-ins and bots'], failed: [] });
  });

  it('does not wait for the status that a phone may not read', async () => {
    client.removeQueries({ queryKey: ANYWHERE_STATUS_QUERY_KEY });
    await fail(ANYWHERE_STATUS_QUERY_KEY);
    expect(missingSources(client)).toEqual({ reading: [], failed: ['sign-ins and bots'] });
    client.setQueryData(NEEDS_YOU_FEEDS_QUERY_KEY, { revision: 1, feeds: {}, unanswered: [] });
    expect(missingSources(client)).toEqual({ reading: [], failed: [] });
    // Named as unanswered: the server lets this viewer read it.
    client.setQueryData(NEEDS_YOU_FEEDS_QUERY_KEY, { revision: 1, feeds: {}, unanswered: ['mcpSignIns'] });
    expect(missingSources(client)).toEqual({ reading: [], failed: ['sign-ins and bots'] });
  });
});
