/**
 * PAN-7110 WI-9: the details card (FR-2, FR-10; D-13).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationList, type Conversation } from '../ConversationList';
import { DETAILS_HOVER_MS, useDetailsCardStore } from '../ConversationDetailsCard';
import { rowByName } from './threadRowFixture';

vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: async () => ({ links: [] }),
  setMachineHidden: async () => ({ status: 200, body: {} }),
}));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingAgentRequestDecisions: () => ({ decisions: [], isFetched: true }),
  useConversationPendingInputRows: () => [],
}));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

function conv(id: number, name: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, name, tmuxSession: `conv-${name}`, status: 'ended', cwd: '/tmp/project', issueId: null,
    createdAt: `2026-10-19T00:0${id}:00Z`, endedAt: null, lastAttachedAt: null, sessionAlive: false,
    title: `Conversation ${name}`, harness: 'claude-code', model: 'claude-opus-5-5', ...extra,
  } as Conversation;
}

function renderList(rows: Conversation[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['conversations'], rows);
  client.setQueryData(['registered-projects'], []);
  render(
    <QueryClientProvider client={client}>
      <ConversationList selectedConversation={null} onSelectConversation={vi.fn()} />
    </QueryClientProvider>,
  );
}

const card = () => screen.queryByTestId('conversation-details-card');
const fact = (key: string) => card()!.querySelector(`[data-fact="${key}"] dd`)?.textContent ?? null;

beforeEach(() => { localStorage.clear(); useDetailsCardStore.getState().hide(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); act(() => useDetailsCardStore.getState().hide()); });

describe('ConversationDetailsCard (PAN-7110 WI-9)', () => {
  it('shows a successor\'s full title and every source, oldest first', () => {
    renderList([
      conv(1, 'root', { title: 'Plan the export pipeline rework' }),
      conv(2, 'second', { parentConversationId: 1, title: 'Build the export queue' }),
      conv(3, 'third', { parentConversationId: 2, title: 'Fix the export queue after the review findings, with a long title', branch: 'feature/demo-112', totalTokens: 3_300_000 }),
    ]);
    fireEvent.keyDown(rowByName('third'), { key: 'i' });
    const dialog = screen.getByRole('dialog', { name: 'Details of Fix the export queue after the review findings, with a long title' });
    expect(within(dialog).getByText('Fix the export queue after the review findings, with a long title')).toBeInTheDocument();
    const path = [...within(dialog).getByTestId('details-path').querySelectorAll('li')].map((li) => li.textContent);
    expect(path).toEqual(['Plan the export pipeline rework', 'Build the export queue', 'Continued from the line above']);
    expect(fact('Branch')).toBe('feature/demo-112');
    expect(fact('Tokens')).toBe('3.3M');
    expect(fact('Name')).toBe('third');
    expect(fact('Model')).toBe('Opus 5.5 in Claude Code');
    expect(fact('Cost')).toBeNull();
  });

  it('names a first source that is not in the list (archived) from the stored label, once', () => {
    renderList([
      conv(2, 'second', { parentConversationId: 1, parentConversationName: 'plan-the-rework', title: 'Build the export queue' }),
      conv(3, 'third', { parentConversationId: 2, title: 'Fix the export queue' }),
    ]);
    fireEvent.keyDown(rowByName('third'), { key: 'i' });
    const path = [...screen.getByTestId('details-path').querySelectorAll('li')].map((li) => li.textContent);
    expect(path).toEqual(['plan-the-rework', 'Build the export queue', 'Continued from the line above']);
  });

  it('keeps a card pinned by `i` when a hover timer was already pending', () => {
    vi.useFakeTimers();
    renderList([conv(1, 'solo')]);
    fireEvent.pointerOver(within(rowByName('solo')).getByTestId('conversation-title'), { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.keyDown(rowByName('solo'), { key: 'i' });
    act(() => { vi.advanceTimersByTime(DETAILS_HOVER_MS); });
    expect(card()).toHaveAttribute('role', 'dialog');
  });

  it('shows a lane\'s task title, run, role, iteration, report and verdict', () => {
    renderList([
      conv(1, 'launcher', { title: 'Run the polish pass' }),
      conv(2, 'builder', { parentConversationId: 1, laneKey: 'focus-order', laneRole: 'builder', laneIteration: 2, gauntletRun: 'settings-polish',
        title: 'Keep keyboard focus in reading order', laneReport: { seq: 1, at: 'x', status: 'done' },
        laneLatestVerdict: { value: 'NOT_YET', defects: 2, criticId: 3, criticRoute: '3' } }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^Show 1 lane.* of Run the polish pass$/ }));
    fireEvent.keyDown(rowByName('builder'), { key: 'i' });
    expect(card()).toHaveAttribute('role', 'dialog');
    expect(fact('Task')).toBe('Keep keyboard focus in reading order');
    expect(fact('Run')).toBe('settings-polish');
    expect(fact('Lane')).toBe('Builder focus-order, iteration 2');
    expect(fact('Report')).toBe('done');
    expect(fact('Critic says')).toBe('NOT YET 2');
    const path = [...screen.getByTestId('details-path').querySelectorAll('li')].map((li) => li.textContent);
    expect(path).toEqual(['Run the polish pass', 'Lane of the line above']);
  });

  it('opens as a tooltip after the pointer rests on a title for 550 ms, and closes when it leaves', () => {
    vi.useFakeTimers();
    renderList([conv(1, 'solo')]);
    const title = within(rowByName('solo')).getByTestId('conversation-title');
    fireEvent.pointerOver(title, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(DETAILS_HOVER_MS - 1); });
    expect(card()).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(card()).toHaveAttribute('role', 'tooltip');
    fireEvent.pointerOut(title, { pointerType: 'mouse' });
    expect(card()).toBeNull();
  });

  it('does not open from a touch', () => {
    vi.useFakeTimers();
    renderList([conv(1, 'solo')]);
    fireEvent.pointerOver(within(rowByName('solo')).getByTestId('conversation-title'), { pointerType: 'touch' });
    act(() => { vi.advanceTimersByTime(DETAILS_HOVER_MS * 2); });
    expect(card()).toBeNull();
  });

  it('opened from the menu, stays on pointer leave and closes on Escape, returning focus to the row', () => {
    renderList([conv(1, 'solo')]);
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Conversation solo' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Full name and details' }));
    expect(card()).toHaveAttribute('role', 'dialog');
    fireEvent.pointerOut(within(rowByName('solo')).getByTestId('conversation-title'), { pointerType: 'mouse' });
    expect(card()).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card()).toBeNull();
    expect(rowByName('solo')).toHaveFocus();
  });

  it('a pinned card closes on a scroll and on a click elsewhere, but not on a click inside it', () => {
    renderList([conv(1, 'solo')]);
    fireEvent.keyDown(rowByName('solo'), { key: 'i' });
    fireEvent.pointerDown(card()!);
    expect(card()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(card()).toBeNull();

    fireEvent.keyDown(rowByName('solo'), { key: 'i' });
    act(() => useDetailsCardStore.setState({ openedAt: performance.now() - 1000 }));
    fireEvent.scroll(window);
    expect(card()).toBeNull();
  });

  it('`i` again closes the card', () => {
    renderList([conv(1, 'solo')]);
    fireEvent.keyDown(rowByName('solo'), { key: 'i' });
    expect(card()).not.toBeNull();
    fireEvent.keyDown(rowByName('solo'), { key: 'i' });
    expect(card()).toBeNull();
  });
});
