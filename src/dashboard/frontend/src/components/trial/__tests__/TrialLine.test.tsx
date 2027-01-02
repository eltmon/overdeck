/** PAN-8467: the line at the top of a trial, and the way out of it. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { TrialLine } from '../TrialLine';
import { TrialWindow } from '../TrialWindow';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));

const show = () => render(<QueryClientProvider client={new QueryClient()}><TrialLine /></QueryClientProvider>);

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.trial;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TrialLine', () => {
  it.each([undefined, 'running', 'ended'])('is not on a page of the own Overdeck (%s)', (says) => {
    if (says) document.documentElement.dataset.trial = says;
    expect(show().container).toBeEmptyDOMElement();
  });

  it('says where the person is, and leads back to the page that started the trial', async () => {
    document.documentElement.dataset.trial = 'inside';
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    let answer!: (response: Response) => void;
    const { assertNoUnexpectedRequests } = installStrictFetchMock(({ method, url }) => (
      method === 'POST' && url === '/api/trial/end' ? new Promise<Response>((resolve) => { answer = resolve; }) : undefined
    ));
    show();
    expect(screen.getByRole('status')).toHaveTextContent('This is a trial. Your own Overdeck is not touched.');
    fireEvent.click(screen.getByRole('button', { name: 'End the trial' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Your trial ends…'));
    expect(screen.queryByRole('button')).toBeNull();
    await act(async () => answer(Response.json({ kind: 'inside', parentUrl: 'http://localhost:3010' })));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('http://localhost:3010'));
    expect(screen.queryByRole('button')).toBeNull();
    await assertNoUnexpectedRequests();
  });

  it('says why the trial did not end, and asks again', async () => {
    document.documentElement.dataset.trial = 'inside';
    installStrictFetchMock(() => Response.json({ error: 'The Overdeck that started this trial has stopped.' }, { status: 409 }));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'End the trial' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Overdeck that started this trial has stopped.');
    expect(screen.getByRole('button', { name: 'End the trial' })).toBeInTheDocument();
  });
});

describe('TrialWindow', () => {
  const open = () => render(<QueryClientProvider client={new QueryClient()}><TrialWindow><main>A pop-out</main></TrialWindow></QueryClientProvider>);

  it('has the line in a trial', () => {
    document.documentElement.dataset.trial = 'inside';
    open();
    expect(screen.getByRole('status')).toHaveTextContent('This is a trial.');
    expect(screen.getByRole('main')).toHaveTextContent('A pop-out');
  });

  it('adds nothing around the page of the own Overdeck', () => {
    expect(open().container.firstElementChild).toBe(screen.getByRole('main'));
  });
});
