// The details behind the token rate, on hover or focus of the agents button
// (PAN-7208). Mounted only while it is open, so its queries and store reads cost
// nothing the rest of the time.

import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getHarnessBehavior, normalizeHarnessName, type HarnessTokenReporting } from '@overdeck/contracts';

import { fetchConversations } from '../../components/CommandDeck/ConversationList';
import { providerName } from '../../components/usage/format';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { formatIssueRef } from '../../lib/issueLabel';
import { CONVERSATIONS_SHARED_STALE_MS, type WorkingRow } from '../../lib/selectors/agentsWorking';
import { selectIssues, useDashboardStore } from '../../lib/store';
import { formatTokenRate, rowReporting, type TokenRateState, type TokenRateView } from '../../lib/tokenRate';
import type { Agent, Issue } from '../../types';

const TOP_SESSIONS = 3;

function shareText(output: number, total: number): string {
  const percent = (output / total) * 100;
  return percent < 1 ? '<1 %' : `${Math.round(percent)} %`;
}

/** Display names of the working harnesses of one reporting class, each once. */
function harnessNames(rows: readonly WorkingRow[], reporting: HarnessTokenReporting): string[] {
  const names = rows
    .filter((row) => !row.linked && rowReporting(row) === reporting)
    .map((row) => getHarnessBehavior(normalizeHarnessName(row.harness)).displayName);
  return [...new Set(names)];
}

function Line({ name, value, strong = false }: { name: string; value: string; strong?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-4 ${strong ? 'font-medium' : ''}`}>
      <span className={`min-w-0 truncate ${strong ? 'text-foreground' : 'text-muted-foreground'}`}>{name}</span>
      <span className="shrink-0 tabular-nums text-foreground">{value}</span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-2 border-t border-border pt-1.5">
      <div className="font-medium text-foreground">{title}</div>
      {children}
    </div>
  );
}

export function TokenRateCard({ state, view, rows }: { state: TokenRateState; view: TokenRateView; rows: readonly WorkingRow[] }) {
  const { formatCost } = useMoneyFormat();
  const agentsById = useDashboardStore((s) => s.agentsById) as unknown as Record<string, Agent | undefined>;
  const issues = useDashboardStore(selectIssues) as unknown as Issue[];
  // The cache useAgentsWorking keeps fresh (PAN-6485); no poller of its own.
  const { data: conversations } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    staleTime: CONVERSATIONS_SHARED_STALE_MS,
  });

  const { snapshot, stale } = state;
  if (!snapshot || stale) return <div data-testid="token-rate-card">No token data yet.</div>;

  const { average } = snapshot;
  // Nothing counted while a harness that reports late works: unknown, not zero.
  const amount = (value: number, text: string) => (value === 0 && view.kind === 'missing' ? '—' : text);
  const tokens = (value: number) => amount(value, formatTokenRate(value));
  const providerTotal = snapshot.providers.reduce((sum, provider) => sum + provider.output, 0);
  const sessionName = (sessionId: string): string => {
    const conversation = (Array.isArray(conversations) ? conversations : []).find((c) => c.tmuxSession === sessionId);
    if (conversation) return conversation.title || conversation.name;
    const issueId = agentsById[sessionId]?.issueId;
    const issue = issueId ? issues.find((candidate) => candidate.identifier.toUpperCase() === issueId.toUpperCase()) : undefined;
    return formatIssueRef(issueId, issue?.title) ?? sessionId;
  };

  return (
    <div data-testid="token-rate-card" className="w-[226px]">
      <div className="font-medium text-foreground">Tokens per minute</div>
      <div className="mb-1 text-muted-foreground">Average of the last 5 minutes</div>
      <Line name="Output" value={tokens(average.output)} />
      <Line name="New input" value={tokens(average.input)} />
      <Line name="Written to the cache" value={tokens(average.cacheWrite)} />
      <Line name="Read from the cache" value={tokens(average.cacheRead)} />
      <Line name="Total" value={tokens(average.output + average.input + average.cacheWrite + average.cacheRead)} strong />
      <Line name="Requests" value={amount(average.requests, String(average.requests))} />

      {snapshot.sessions.length > 0 && (
        <Section title="Writing the most">
          {snapshot.sessions.slice(0, TOP_SESSIONS).map(({ sessionId, output }) => (
            <Line key={sessionId} name={sessionName(sessionId)} value={formatTokenRate(output)} />
          ))}
        </Section>
      )}

      {snapshot.providers.length > 0 && (
        <Section title="By provider">
          {snapshot.providers.map(({ provider, output }) => (
            <Line key={provider} name={providerName(provider)} value={shareText(output, providerTotal)} />
          ))}
        </Section>
      )}

      <div className="mt-2 border-t border-border pt-1.5">
        <Line name="Cost per hour" value={formatCost(snapshot.costUsdLastHour)} strong />
        <div className="text-muted-foreground">API price, without a subscription</div>
      </div>

      <LateLines rows={rows} />
    </div>
  );
}

/** Which of the sessions at work the figures leave out, or count late. */
function LateLines({ rows }: { rows: readonly WorkingRow[] }) {
  const lines = [
    ...harnessNames(rows, 'swept').map((name) => `${name} reports up to 5 minutes late.`),
    ...harnessNames(rows, 'not-live').map((name) => `${name} is not counted live.`),
    ...(rows.some((row) => row.linked) ? ['Sessions on linked machines are not counted here.'] : []),
  ];
  if (lines.length === 0) return null;
  return (
    <div className="mt-2 border-t border-border pt-1.5 text-muted-foreground">
      {lines.map((line) => <div key={line}>{line}</div>)}
    </div>
  );
}
