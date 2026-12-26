import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TokenRateSnapshot } from '@overdeck/contracts';

import type { WorkingRow } from '../../lib/selectors/agentsWorking';
import { useDashboardStore } from '../../lib/store';
import { rowReporting, tokenRateView } from '../../lib/tokenRate';
import { TokenRateCard } from './TokenRateCard';

const CONVERSATIONS = [{ name: '20261224-de65', tmuxSession: 'conv-20261224-de65', title: 'Fort fixes' }];

const SNAPSHOT: TokenRateSnapshot = {
  lastMinute: '2026-12-24T11:59:00.000Z',
  outputByMinute: Array.from({ length: 30 }, () => 47_000),
  average: { output: 47_000, input: 3_000, cacheWrite: 150_000, cacheRead: 5_000_000, requests: 12.4 },
  sessions: [],
  providers: [],
  costUsdLastHour: 12.5,
};

function workingRow(harness: string, extra: Partial<WorkingRow> = {}): WorkingRow {
  return { key: harness, kind: 'agent', id: harness, label: harness, role: 'building', harness, ...extra };
}

function renderCard(snapshot: TokenRateSnapshot | null, rows: WorkingRow[] = [], stale = false): string[] {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], CONVERSATIONS);
  const state = { snapshot, stale };
  render(
    <QueryClientProvider client={client}>
      <TokenRateCard state={state} view={tokenRateView(state, rows.map(rowReporting))} rows={rows} />
    </QueryClientProvider>,
  );
  // One string per visible line: a name and its value, or a sentence.
  return [...screen.getByTestId('token-rate-card').querySelectorAll('div')]
    .filter((div) => !div.querySelector('div'))
    .map((div) => [...div.childNodes].map((node) => node.textContent).join(': '));
}

describe('TokenRateCard (PAN-7208)', () => {
  beforeEach(() => {
    useDashboardStore.setState({
      agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1' } },
      issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'First issue' }],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    useDashboardStore.setState({ agentsById: {}, issuesRaw: [] } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('shows the four kinds of tokens, their total and the requests', () => {
    expect(renderCard(SNAPSHOT).slice(0, 8)).toEqual([
      'Tokens per minute',
      'Average of the last 5 minutes',
      'Output: 47k',
      'New input: 3k',
      'Written to the cache: 150k',
      'Read from the cache: 5M',
      'Total: 5.2M',
      'Requests: 12.4',
    ]);
  });

  it('names the first three sessions by title, by issue, and by id when nothing matches', () => {
    const lines = renderCard({
      ...SNAPSHOT,
      sessions: [
        { sessionId: 'conv-20261224-de65', output: 30_000 },
        { sessionId: 'agent-pan-1', output: 9_000 },
        { sessionId: 'agent-gone', output: 800 },
        { sessionId: 'conv-fourth', output: 10 },
      ],
    });
    const heading = lines.indexOf('Writing the most');
    expect(lines.slice(heading, heading + 4)).toEqual([
      'Writing the most', 'Fort fixes: 30k', 'PAN-1 — First issue: 9k', 'agent-gone: 800',
    ]);
    expect(lines.join()).not.toContain('conv-fourth');
  });

  it('leaves out an empty list with its heading', () => {
    const lines = renderCard(SNAPSHOT);
    expect(lines).not.toContain('Writing the most');
    expect(lines).not.toContain('By provider');
  });

  it("shows each provider's share of the output, and the cost as an API price", () => {
    const lines = renderCard({
      ...SNAPSHOT,
      providers: [{ provider: 'anthropic', output: 7_500 }, { provider: 'openai', output: 2_480 }, { provider: 'custom', output: 20 }],
    });
    expect(lines).toEqual(expect.arrayContaining(['Anthropic: 75 %', 'OpenAI: 25 %', 'Other: <1 %']));
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/^Cost per hour: \$12\.50$/), 'API price, without a subscription']));
  });

  it('says which harnesses at work report late or not at all, each once', () => {
    const lines = renderCard(SNAPSHOT, [
      workingRow('claude-code'), workingRow('codex'), workingRow('codex'), workingRow('kimi-code'),
      workingRow('claude-code', { linked: true }),
    ]);
    expect(lines.slice(-3)).toEqual([
      'Codex reports up to 5 minutes late.',
      'Kimi Code is not counted live.',
      'Sessions on linked machines are not counted here.',
    ]);
  });

  it('shows a dash, never zero, when nothing was counted while Codex works', () => {
    const nothing = { ...SNAPSHOT, average: { output: 0, input: 0, cacheWrite: 0, cacheRead: 0, requests: 0 } };
    expect(renderCard(nothing, [workingRow('codex')])).toEqual(expect.arrayContaining(['Output: —', 'Total: —', 'Requests: —']));
  });

  it.each([[null, false], [SNAPSHOT, true]] as const)('says so when there is no current snapshot (%#)', (snapshot, stale) => {
    renderCard(snapshot, [], stale);
    expect(screen.getByTestId('token-rate-card')).toHaveTextContent(/^No token data yet\.$/);
  });
});
