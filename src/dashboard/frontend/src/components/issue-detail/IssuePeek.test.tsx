/**
 * PAN-2908 · C-CONVO — IssuePeek tests (hover intent → glance card).
 */
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render as renderBare, screen, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { IssueStateLine } from '../issue-times/IssueStateLine';
import { IssuePeek } from './IssuePeek';
import { useDashboardStore } from '../../lib/store';
import { useConvoDock } from '../../lib/convoDock';
import type { Issue } from '../../types';

const issue = {
  id: 'PAN-1',
  identifier: 'PAN-1',
  title: 'Test the peek',
  status: 'In Progress',
  state: 'in_progress',
  priority: 2,
  labels: [],
  url: '',
} as Issue;

const NOW = Date.parse('2026-12-27T12:00:00Z');

/** The page's own data: no project list and no conversations. */
function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], []);
  return renderBare(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function seed() {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [issue],
    agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work' } },
    observationsByIssueId: {
      'PAN-1': [{
        id: 'obs-1',
        timestamp: new Date().toISOString(),
        projectId: 'overdeck',
        workspaceId: 'ws',
        issueId: 'PAN-1',
        runId: 'r1',
        sessionId: 's1',
        agentRole: 'work',
        agentHarness: 'claude-code',
        gitBranch: 'feature/pan-1',
        sourceTranscriptOffset: 0,
        actionStatus: null,
        narrative: 'finished task 4 of 13 — provider behind env flag',
        summary: '',
        files: [],
        tags: [],
        tokens: {},
        model: 'sonnet-5',
      }],
    },
  } as never);
}

describe('IssuePeek (C-CONVO)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useConvoDock.setState({ items: [], expanded: false });
    seed();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['below the pointer', 100, { top: '112px', bottom: '' }],
    ['above it near the bottom of the window', window.innerHeight - 40, { top: '', bottom: '52px' }],
  ])('opens %s, so that a click still reaches the row (PAN-8027)', (_where, clientY, place) => {
    render(<IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>);
    fireEvent.mouseEnter(screen.getByTestId('row'), { clientX: window.innerWidth - 10, clientY });
    act(() => { vi.advanceTimersByTime(400); });
    const { top, bottom, left } = document.querySelector<HTMLElement>('[data-component="issue-peek"]')!.style;
    expect({ top, bottom }).toEqual(place);
    expect(left).toBe(`${window.innerWidth - 400}px`);
  });

  it('shows the glance card after hover intent with phase dots and the last-said line', () => {
    render(<IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>);
    expect(document.querySelector('[data-component="issue-peek"]')).toBeNull();

    fireEvent.mouseEnter(screen.getByTestId('row'), { clientX: 100, clientY: 100 });
    act(() => { vi.advanceTimersByTime(400); });

    const peek = document.querySelector('[data-component="issue-peek"]');
    expect(peek).not.toBeNull();
    expect(screen.getByText('finished task 4 of 13 — provider behind env flag')).toBeInTheDocument();
    expect(document.querySelector('[data-component="phase-dots"]')).not.toBeNull();
  });

  it('says of a merged issue what its row says, how long it is open and what took longest (PAN-7616)', () => {
    vi.setSystemTime(NOW);
    const ago = (minutes: number) => NOW - minutes * 60_000;
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, createdAt: new Date(ago(28 * 60)).toISOString() }],
      agentsById: {},
      derivedIssueStateByIssueId: { 'PAN-1': {
        issueId: 'PAN-1', state: 'merged', closeOut: { status: 'held', reason: 'it is parked', details: 'It has the label "parked".', needsYou: true },
        times: { spans: [{ step: 'build', from: ago(90), to: ago(60) }, { step: 'tests', from: ago(60), to: ago(15) }, { step: 'closing', from: ago(15) }] },
      } },
    } as never);
    render(<><IssueStateLine issueId="PAN-1" standing={null} /><IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek></>);
    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(400); });
    const card = document.querySelector('[data-component="issue-peek"]')!;
    expect(screen.getByTestId('issue-peek-state')).toHaveTextContent(/^Merged, not closed: it is parked$/);
    expect(screen.getByTestId('issue-peek-state').textContent).toBe(screen.getByTestId('issue-state-words').textContent);
    expect(card.textContent).not.toMatch(/complete/i);
    expect(card).toContainElement(screen.getByRole('img', { name: /^Time in each step: Built 30m, Waited for tests 45m/ }));
    expect(card).toHaveTextContent('Open 1d 4h. Worked on for 1h 30m, 67% of it waiting. Longest: waited for tests, 45m.');
  });

  it.each([
    ['stuck', 'Building', 'The agent got stuck', 'It makes no progress.'],
    ['needs-you', 'Needs you', 'The agent has a question', 'Work waits until you answer.'],
  ])('has the word, the headline and the sentence of the table: %s (PAN-8028)', (attention, word, headline, sentence) => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', attention } } } as never);
    render(<IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>);
    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByTestId('issue-peek-state')).toHaveTextContent(word);
    expect(screen.getByTestId('issue-peek-headline')).toHaveTextContent(headline);
    expect(screen.getByTestId('issue-peek-sentence')).toHaveTextContent(sentence);
  });

  it('does not open on a drive-by hover', () => {
    render(<IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>);
    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.mouseLeave(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(400); });
    expect(document.querySelector('[data-component="issue-peek"]')).toBeNull();
  });

  it('a click cancels the waiting card and closes an open one, also when the control stops the click (PAN-8027)', () => {
    render(<IssuePeek issueId="PAN-1"><button data-testid="row" onClick={(event) => event.stopPropagation()}>row</button></IssuePeek>);
    const card = () => document.querySelector('[data-component="issue-peek"]');
    fireEvent.mouseEnter(screen.getByTestId('row'));
    fireEvent.click(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(card()).toBeNull();

    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(400); });
    expect(card()).not.toBeNull();
    fireEvent.click(screen.getByTestId('row'));
    expect(card()).toBeNull();
  });

  it('shows nothing on a screen without hover, where a tap sends mouseenter too', () => {
    const spy = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList);
    render(<IssuePeek issueId="PAN-1"><div data-testid="row">row</div></IssuePeek>);
    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.querySelector('[data-component="issue-peek"]')).toBeNull();
    spy.mockRestore();
  });

  it('pop into dock adds the issue to the conversation dock', () => {
    render(<IssuePeek issueId="PAN-1" onDock={(id) => useConvoDock.getState().add(id)}><div data-testid="row">row</div></IssuePeek>);
    fireEvent.mouseEnter(screen.getByTestId('row'));
    act(() => { vi.advanceTimersByTime(400); });
    fireEvent.click(screen.getByText('pop into dock'));
    expect(useConvoDock.getState().items.map((i) => i.issueId)).toEqual(['PAN-1']);
  });
});
