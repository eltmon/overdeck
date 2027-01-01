/** PAN-8316: the question, with the words of the plan, for three accounts, one and none. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StartAccount, StartAccountReport } from '@overdeck/contracts';

import { getDefaultConversationModel } from '../../../chat/defaultConversationModel';
import { WAITING_START_QUERY_KEY } from '../../../../lib/waitingStart';
import { AccountQuestion } from '../AccountQuestion';

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const ALL: StartAccount[] = ['claude', 'chatgpt', 'google'];
const NEW_GOOGLE = 'Overdeck cannot make anything without one. A new Google account costs nothing, and it may be enough. You must be 18 or older, and it does not work in every country.';
let startAccount: StartAccountReport | null;
let report: () => Response | Promise<Response>;
let answer: () => Response | Promise<Response>;
let client: QueryClient;

const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const posts = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/start-account').map(([, init]) => JSON.parse(String(init!.body)) as unknown);
const reads = (url: string) => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === url).length;

function show(conversation?: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AccountQuestion {...(conversation ? { conversation } : {})} /></QueryClientProvider>);
}

beforeEach(() => {
  startAccount = { account: null, signedIn: false, asks: true, offered: ALL };
  report = () => Response.json({ platform: 'linux', allRequiredFound: true, checks: [], startAccount });
  answer = () => Response.json({ model: 'gemini-4-carbon', waiting: null });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input) === '/api/start-account' ? answer() : report())));
});
afterEach(() => vi.unstubAllGlobals());

describe('AccountQuestion', () => {
  it('offers the three accounts with what each needs', async () => {
    show('conv-1');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
    expect(buttons()).toEqual([]);
    await screen.findByText('Continue with Claude');
    expect(buttons()).toEqual([
      'Continue with ClaudeNeeds a paid plan',
      'Continue with ChatGPTThe account you use for ChatGPT',
      'Continue with GoogleMay also work without paying. 18 or older, not in every country',
      'I have none of these',
    ]);
  });

  it.each([
    ['the check fails', () => Response.json({}, { status: 500 })],
    ['the server is older', () => Response.json({ checks: [] })],
  ])('offers all three when %s', async (_case, failing) => {
    report = failing;
    show();
    await waitFor(() => expect(buttons()).toHaveLength(4), { timeout: 5_000 });
  });

  it('sends the choice once, for this conversation, and keeps the answer', async () => {
    const waiting = { name: 'conv-1', text: 'a', wait: { state: 'starting', line: '', action: null }, account: 'chatgpt', canChangeAccount: true };
    let reply = (_response: Response) => {};
    answer = () => new Promise<Response>((resolve) => { reply = resolve; });
    show('conv-1');
    await screen.findByText('Continue with ChatGPT');
    press(/^Continue with ChatGPT/);
    await waitFor(() => expect(posts()).toEqual([{ account: 'chatgpt', conversation: 'conv-1' }]));
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    const before = reads('/api/prerequisites');
    reply(Response.json({ model: 'gpt-6.1-terra', waiting }));
    await waitFor(() => expect(client.getQueryData(WAITING_START_QUERY_KEY)).toEqual({ waiting }));
    expect(getDefaultConversationModel()).toBe('gpt-6.1-terra');
    await waitFor(() => expect(reads('/api/prerequisites')).toBe(before + 1));
  });

  it('answers "I have none of these" with a new Google account, and goes back', async () => {
    show();
    await screen.findByText('I have none of these');
    press('I have none of these');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('You need one of these accounts');
    expect(screen.getByText(NEW_GOOGLE)).toBeVisible();
    expect(buttons()).toEqual(['Make a Google account', 'Go back']);
    press('Go back');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
    press('I have none of these');
    press('Make a Google account');
    await waitFor(() => expect(posts()).toEqual([{ account: 'google' }]));
  });

  it('names the one account that is offered', async () => {
    startAccount = { account: null, signedIn: false, asks: true, offered: ['google'] };
    show();
    expect(await screen.findByRole('heading', { name: 'Do you have a Google account?' })).toBeVisible();
    expect(screen.getByText('Other accounts come later.')).toBeVisible();
    expect(buttons()).toEqual([expect.stringMatching(/^Continue with Google/), "I don't have one"]);
  });

  it('promises no Google account where that cannot work', async () => {
    startAccount = { account: null, signedIn: false, asks: true, offered: ['claude'] };
    show();
    await screen.findByText("I don't have one");
    press("I don't have one");
    expect(screen.getByText('Overdeck cannot make anything without one.')).toBeVisible();
    expect(buttons()).toEqual(['Go back']);
  });

  it('has nothing to offer where no account works', async () => {
    startAccount = { account: null, signedIn: false, asks: false, offered: [] };
    show('conv-1');
    expect(await screen.findByRole('heading', { name: 'You need one of these accounts' })).toBeVisible();
    expect(buttons()).toEqual([]);
  });

  it.each([
    ['could not be stored', { error: 'The account could not be stored' }, 500],
    ['is not possible here any more', { error: 'x', code: 'not-offered' }, 409],
  ])('says so when the choice %s, and the same button works again', async (_case, body, status) => {
    answer = () => Response.json(body, { status });
    show();
    await screen.findByText('Continue with Claude');
    press(/^Continue with Claude/);
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    answer = () => Response.json({ model: 'claude-opus-5-5', waiting: null });
    press(/^Continue with Claude/);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(posts()).toHaveLength(2);
  });

  it.each(['already-started', 'being-sent'])('reads the state again and blames nobody after %s', async (code) => {
    answer = () => Response.json({ error: 'x', code }, { status: 409 });
    show('conv-1');
    await screen.findByText('Continue with Claude');
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    press(/^Continue with Claude/);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: WAITING_START_QUERY_KEY }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
