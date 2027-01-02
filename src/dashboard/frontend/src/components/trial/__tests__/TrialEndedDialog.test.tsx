/** PAN-8467: the question after the end of a trial. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TrialMade, TrialState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTrialView } from '../../../lib/trial';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { TrialEndedDialog } from '../TrialEndedDialog';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));

const NOTHING: TrialMade = { conversations: { names: [], total: 0 }, files: { names: [], total: 0 } };
let state: TrialState;
let asked: string[];
let fails: boolean;

function show(first: TrialState, says: string | null = 'ended') {
  state = first;
  if (says) document.documentElement.dataset.trial = says;
  installStrictFetchMock(({ method, url }) => {
    asked.push(`${method} ${url}`);
    if (method === 'GET' && url === '/api/trial') return Response.json(state);
    if (fails) return Response.json({ error: 'A program of the trial still runs.' }, { status: 409 });
    state = url === '/api/trial/delete' ? { kind: 'none' } : { kind: 'left', made: NOTHING };
    return Response.json(state);
  });
  render(<QueryClientProvider client={new QueryClient()}><TrialEndedDialog /></QueryClientProvider>);
}
const dialog = (name: string) => screen.findByRole('alertdialog', { name });

beforeEach(() => {
  asked = [];
  fails = false;
  useTrialView.setState({ follows: false, asksDelete: false });
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.trial;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('TrialEndedDialog', () => {
  it('asks nothing on a page without a trial', async () => {
    show({ kind: 'none' }, null);
    await act(async () => {});
    expect(asked).toEqual([]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('says that nothing was made, with the focus on the answer that loses nothing', async () => {
    show({ kind: 'ended', made: NOTHING });
    const question = await dialog('Your trial has ended');
    expect(question).toHaveAccessibleDescription('Nothing was made in it.');
    expect(within(question).getByRole('button', { name: 'Keep it' })).toHaveFocus();
  });

  it('goes away when another page has answered it', async () => {
    vi.useFakeTimers();
    show({ kind: 'ended', made: NOTHING });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    state = { kind: 'left', made: NOTHING };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('forgets "Delete the trial" when another page has deleted it, so the next kept trial is not asked about', async () => {
    vi.useFakeTimers();
    show({ kind: 'running', url: 'http://127.0.0.1:4000' });
    useTrialView.setState({ follows: true, asksDelete: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    state = { kind: 'left', made: NOTHING };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('names the one thing that was made', async () => {
    show({ kind: 'ended', made: { ...NOTHING, conversations: { names: ['A small game'], total: 1 } } });
    const question = await dialog('Your trial has ended');
    expect(within(question).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['A small game']);
    expect(question).toHaveTextContent('Conversations');
    expect(question).not.toHaveTextContent('Files');
    expect(question).not.toHaveTextContent('more');
  });

  it('names five of eight, and how many more there are', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    show({ kind: 'ended', made: { conversations: { names, total: 8 }, files: { names: ['page.html'], total: 1 } } });
    const question = await dialog('Your trial has ended');
    expect(within(question).getAllByRole('listitem')).toHaveLength(6);
    expect(question).toHaveTextContent('and 3 more');
  });

  it('deletes only when the person says so', async () => {
    show({ kind: 'ended', made: NOTHING });
    fireEvent.click(within(await dialog('Your trial has ended')).getByRole('button', { name: 'Delete the trial' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(asked).toEqual(['GET /api/trial', 'POST /api/trial/delete']);
  });

  it.each(['the button', 'Escape'])('keeps it with %s', async (how) => {
    show({ kind: 'ended', made: NOTHING });
    const keep = within(await dialog('Your trial has ended')).getByRole('button', { name: 'Keep it' });
    if (how === 'Escape') fireEvent.keyDown(keep, { key: 'Escape' });
    else fireEvent.click(keep);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(asked).toEqual(['GET /api/trial', 'POST /api/trial/keep']);
  });

  it('says why it was not deleted, and asks again', async () => {
    fails = true;
    show({ kind: 'ended', made: NOTHING });
    const question = await dialog('Your trial has ended');
    fireEvent.click(within(question).getByRole('button', { name: 'Delete the trial' }));
    expect(await within(question).findByRole('alert')).toHaveTextContent('A program of the trial still runs.');
    expect(within(question).getByRole('button', { name: 'Delete the trial' })).toBeEnabled();
  });

  it('follows a trial that runs until it has ended', async () => {
    vi.useFakeTimers();
    show({ kind: 'running', url: 'http://127.0.0.1:4001' }, 'running');
    await vi.advanceTimersByTimeAsync(100);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    state = { kind: 'ended', made: NOTHING };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.getByRole('alertdialog', { name: 'Your trial has ended' })).toBeInTheDocument();
  });

  it('asks the same for a kept trial, and only when "Delete the trial" was chosen', async () => {
    show({ kind: 'left', made: { ...NOTHING, files: { names: ['page.html'], total: 1 } } }, null);
    act(() => useTrialView.setState({ follows: true }));
    await waitFor(() => expect(asked).toEqual(['GET /api/trial']));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    act(() => useTrialView.setState({ asksDelete: true }));
    const question = await dialog('Delete the trial?');
    expect(question).toHaveTextContent('page.html');
    fireEvent.click(within(question).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(useTrialView.getState().asksDelete).toBe(false);
  });
});
