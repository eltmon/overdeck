/** PAN-8032: the question before the start of an issue that waits for another one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askStartWait, useStartWait, type StartWaitAnswer, type StartWaitQuestion } from '../lib/startWaitStore';
import { useDashboardStore } from '../lib/store';
import { StartWaitDialogHost } from './StartWaitDialogHost';

const BLOCKED: StartWaitQuestion = { issueId: 'PAN-1', constraint: { kind: 'blocked-by', blockers: ['PAN-2'] }, canWait: true };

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

  it('does not offer to wait when that starts nothing', () => {
    void ask({ canWait: false });
    expect(buttons()).toEqual(['Cancel', 'Start anyway']);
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
