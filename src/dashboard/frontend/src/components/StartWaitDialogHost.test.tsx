/** PAN-8032: the question before the start of an issue that waits for another one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askStartWait, useStartWait, type StartWaitAnswer, type StartWaitQuestion } from '../lib/startWaitStore';
import { useDashboardStore } from '../lib/store';
import { StartWaitDialogHost } from './StartWaitDialogHost';

const BLOCKED: StartWaitQuestion = { issueId: 'PAN-1', reasons: [], constraint: { kind: 'blocked-by', blockers: ['PAN-2'] }, unread: false };

function ask(question: Partial<StartWaitQuestion> = {}) {
  let answer!: Promise<StartWaitAnswer>;
  act(() => { answer = askStartWait({ ...BLOCKED, ...question }); });
  return answer;
}
const dialog = () => within(screen.getByRole('alertdialog'));
const buttons = () => dialog().getAllByRole('button').map((button) => button.textContent).filter(Boolean);

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).startsWith('/api/session-trees') ? { trees: [] } : [])));
  useDashboardStore.setState({
    issuesRaw: [{ id: '2', identifier: 'PAN-2', title: 'New map', status: 'In Progress', labels: [] }],
    agentsById: {}, backendPanesById: {}, bootstrapComplete: true,
    derivedIssueStateByIssueId: { 'PAN-2': { issueId: 'PAN-2', state: 'working', agentLive: true } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><StartWaitDialogHost /></QueryClientProvider>);
});
afterEach(() => {
  act(() => useStartWait.getState().answer('cancel'));
  vi.unstubAllGlobals();
});

describe('StartWaitDialogHost', () => {
  it.each<[string, StartWaitAnswer]>([['Start anyway', 'start'], ['Start when that has landed', 'later'], ['Cancel', 'cancel']])('names the issue with its title and state; "%s" answers and closes', async (name, expected) => {
    const answer = ask();
    expect(screen.getByRole('alertdialog', { name: 'Start PAN-1?' })).toHaveAccessibleDescription('It waits for PAN-2, New map (Building).');
    expect(buttons()).toEqual(['Cancel', 'Start when that has landed', 'Start anyway']);
    fireEvent.click(dialog().getByRole('button', { name }));
    await expect(answer).resolves.toBe(expected);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('has one line for each issue', () => {
    void ask({ constraint: { kind: 'blocked-by', blockers: ['PAN-2', 'PAN-9'], stalled: [{ issue: 'PAN-9', state: 'parked' }] } });
    expect(dialog().getAllByText(/^It waits for/).map((line) => line.textContent)).toEqual(['It waits for PAN-2, New map (Building).', 'It waits for PAN-9 (parked).']);
    expect(dialog().getByRole('button', { name: 'Start when they have landed' })).toBeInTheDocument();
  });

  it('names the code area', () => {
    void ask({ constraint: { kind: 'zone-busy', zone: 'map', zoneTitle: 'Map drawing', holder: 'PAN-2' } });
    expect(dialog().getByText('It waits for PAN-2, New map (Building), which comes first in Map drawing.')).toBeInTheDocument();
  });

  const lines = () => dialog().getAllByText(/\.$/).map((line) => line.textContent);

  it('names each reason before the wait, and does not offer to wait, because a release starts nothing then', () => {
    void ask({ reasons: ['It was set aside.', 'It was ruled out.'] });
    expect(lines()).toEqual(['It was set aside.', 'It was ruled out.', 'It waits for PAN-2, New map (Building).']);
    expect(buttons()).toEqual(['Cancel', 'Start anyway']);
  });

  it('names a reason alone', () => {
    void ask({ reasons: ['It was set aside.'], constraint: null });
    expect(lines()).toEqual(['It was set aside.']);
    expect(buttons()).toEqual(['Cancel', 'Start anyway']);
  });

  it('says that the wait could not be checked, after a reason, and "Try again" answers', async () => {
    const answer = ask({ reasons: ['It was set aside.'], constraint: null, unread: true });
    expect(lines()).toEqual(['It was set aside.', 'Overdeck could not check what this issue waits for.']);
    expect(buttons()).toEqual(['Cancel', 'Try again', 'Start anyway']);
    fireEvent.click(dialog().getByRole('button', { name: 'Try again' }));
    await expect(answer).resolves.toBe('again');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Escape is Cancel', async () => {
    const answer = ask();
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    await expect(answer).resolves.toBe('cancel');
  });

  it('a second question answers the first one with Cancel', async () => {
    const first = ask();
    void ask({ issueId: 'PAN-5' });
    await expect(first).resolves.toBe('cancel');
    expect(screen.getByRole('alertdialog', { name: 'Start PAN-5?' })).toBeInTheDocument();
  });
});
