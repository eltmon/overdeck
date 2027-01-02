/** PAN-8316: the exact words and buttons of each state between Send and the start, and no name of a program. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStartWait, SignInState, StartAccount, WaitingStart } from '@overdeck/contracts';

import { noteAccountChoice } from '../../../../lib/signIn';
import { WAITING_START_QUERY_KEY } from '../../../../lib/waitingStart';
import { WaitingMessage } from '../WaitingMessage';

const popoutTerminal = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/popoutTerminal', () => ({ popoutTerminal }));
vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const NAMES = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy'];
const SAVED = ['A small game', 'Your message is saved'];
const PARTS = 'Overdeck is still getting its parts';
const OTHER = 'Use another account';
const PROGRAMS = /claude code|codex|antigravity|agy|herdr|tmux|node|git|terminal|install/i;
const waits = { state: 'waiting', trigger: 'boot', startedAt: '', retryAt: '', missing: null };
const signIn = (terminal: string) => ({ kind: 'sign-in', terminal, label: 'Sign in to Codex' }) as const;

let jobs: Record<string, unknown>;
let blocked: string[];
let posts: { url: string; body: unknown }[];
let failing: string | null;
let refusedInTrial: boolean;
let choice: () => Response;
let resumed: () => Response | Promise<Response>;
let signInState: SignInState;
const SIGN_IN = '/api/conversations/conv-1/sign-in';
const IN_TRIAL = 'You are signed in on this computer already. A trial cannot show this step here.';
const OPEN_RUN = { state: 'open', offline: false, page: null, codeSent: false } as const;
const everything = vi.fn();

beforeEach(() => {
  jobs = {};
  blocked = [];
  posts = [];
  failing = null;
  refusedInTrial = false;
  choice = () => Response.json({ model: 'claude-opus-5-5', waiting: null });
  resumed = () => Response.json({ name: 'conv-1' });
  signInState = { way: 'browser', run: null };
  noteAccountChoice(null);
  everything.mockClear();
  popoutTerminal.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (failing && url.startsWith(failing)) return Response.json({ error: 'spawn codex ENOENT' }, { status: 500 });
      if (refusedInTrial) return Response.json({ error: IN_TRIAL, code: 'trial' }, { status: 409 });
      if (url === '/api/start-account') return choice();
      if (url === SIGN_IN) {
        const { do: action } = JSON.parse(String(init.body)) as { do: string };
        if (action === 'window') return Response.json({ ...signInState, sessionName: 'reauth-1' });
        signInState = { ...signInState, run: OPEN_RUN };
        return Response.json(signInState);
      }
      if (url.startsWith('/api/prereqs/terminals/')) return Response.json({ sessionName: 'setup' });
      if (url.startsWith('/api/prereqs/installs/')) return Response.json({ block: null, job: { state: 'idle' } });
      return resumed();
    }
    if (url === '/api/prereqs/installs') {
      return Response.json({ targets: Object.fromEntries(NAMES.map((name) => [name, { block: blocked.includes(name) ? 'unsupported-platform' : null, job: jobs[name] ?? { state: 'idle' } }])) });
    }
    if (url === SIGN_IN) return Response.json(signInState);
    if (url === '/api/disk-alert') return Response.json({ level: 'ok' });
    return Response.json({ checks: [], startAccount: { account: null, signedIn: false, asks: true, offered: ['claude', 'chatgpt', 'google'] } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(wait: Partial<ConversationStartWait>, more: Partial<WaitingStart> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const waiting: WaitingStart = {
    name: 'conv-1', text: 'A small game', account: 'chatgpt', canChangeAccount: true, ...more,
    wait: { state: 'needs-you', line: 'Installing Codex, about 2 minutes', action: null, ...wait },
  };
  const { container } = render(<QueryClientProvider client={client}><WaitingMessage waiting={waiting} onShowEverything={everything} /></QueryClientProvider>);
  return { client, container };
}
const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
/** Every text of the screen in its order, without the buttons. */
const words = (container: HTMLElement) => [...container.querySelectorAll('h1, p:not(:has(span)), p > span')].map((node) => node.textContent);
const settle = () => waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(2));

describe('WaitingMessage', () => {
  it.each<[string, Partial<ConversationStartWait>, Partial<WaitingStart>, string[], string[]]>([
    ['parts', { state: 'working' }, {}, [PARTS, "Your message is safe. You don't have to do anything. Overdeck goes on by itself."], [OTHER]],
    ['get-parts', { action: { kind: 'tool', id: 'codex' } }, {}, [PARTS, 'Your message is safe. Overdeck needs your OK to get them.'], ['Get them now', OTHER]],
    ['sign-in', { action: signIn('codex') }, {}, ['Now sign in to ChatGPT', 'Your message goes out by itself when you are signed in.'], ['Sign in to ChatGPT', OTHER]],
    ['sign-in with another program', { action: signIn('grok') }, { account: null }, ['Now sign in', 'Your message goes out by itself when you are signed in.'], ['Sign in', OTHER]],
    ['failed', { state: 'failed', action: { kind: 'retry' } }, {}, ['This did not work, and it is not your fault', 'Your message is saved.'], ['Try again', OTHER]],
    ['failed, delivery unknown', { state: 'failed', action: { kind: 'retry' } }, { canChangeAccount: false },
      ['This did not work, and it is not your fault', 'Overdeck cannot tell whether your message arrived. If you try again, it may arrive twice.'], ['Try again']],
    ['stuck', { action: { kind: 'settings', path: 'Settings → Providers → OpenRouter' } }, {},
      ['Overdeck needs one more thing', 'Your message is saved. Press Show everything to see what is missing.'], ['Show everything', OTHER]],
    ['a program that Overdeck does not get', { action: { kind: 'tool', id: 'kimi' } }, {},
      ['Overdeck needs one more thing', 'Your message is saved. Press Show everything to see what is missing.'], ['Show everything', OTHER]],
    ['on-its-way', { state: 'starting' }, {}, ['One moment. Overdeck is getting ready.'], []],
    ['being sent', { state: 'starting' }, { canChangeAccount: false }, ['One moment. Overdeck is getting ready.'], []],
  ])('%s', async (_state, wait, more, texts, labels) => {
    const { container } = show(wait, more);
    await settle();
    await waitFor(() => expect(words(container)).toEqual([...SAVED, ...texts]));
    expect(buttons()).toEqual(labels);
    expect(container.textContent).not.toMatch(PROGRAMS);
    expect(posts).toEqual([]);
    expect(popoutTerminal).not.toHaveBeenCalled();
  });

  it('asks for the account with the question', async () => {
    show({ action: { kind: 'account' } });
    expect(await screen.findByText('Continue with Google')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
  });

  it('says that there is no internet, only while a job waits for it', async () => {
    jobs = { codex: { ...waits, reason: 'offline' } };
    show({ state: 'working' });
    expect(await screen.findByText('There is no internet connection right now.')).toBeVisible();
  });

  it('gets everything that waits for an OK on a connection that may cost money', async () => {
    jobs = { codex: { ...waits, reason: 'low-data' }, herdr: { ...waits, reason: 'low-data' } };
    show({ action: { kind: 'tool', id: 'codex' } });
    expect(await screen.findByText('Your message is safe. This connection may cost money, so Overdeck waits.')).toBeVisible();
    press('Get them now');
    await waitFor(() => expect(posts.map(({ url }) => url).sort()).toEqual(['/api/prereqs/installs/codex', '/api/prereqs/installs/herdr']));
  });

  it('offers no "Get them now" that could not work on this computer', async () => {
    blocked = ['codex'];
    show({ action: { kind: 'tool', id: 'codex' } });
    expect(await screen.findByRole('heading', { name: 'Overdeck needs one more thing' })).toBeVisible();
    press('Show everything');
    expect(everything).toHaveBeenCalledTimes(1);
  });

  it.each<[StartAccount, string, string]>([['claude', 'claude', 'Claude'], ['chatgpt', 'codex', 'ChatGPT'], ['google', 'agy', 'Google']])('opens the page of %s on a click, and no window', async (account, terminal, name) => {
    const { container } = show({ action: signIn(terminal) }, { account });
    fireEvent.click(await screen.findByRole('button', { name: `Sign in to ${name}` }));
    expect(await screen.findByRole('heading', { name: 'Finish signing in in your browser' })).toHaveFocus();
    expect(words(container).slice(0, 2)).toEqual(SAVED);
    expect(container.textContent).toContain(`You sign in on ${name}'s own page. Overdeck never sees your password. Your idea is saved.`);
    press('Open the page again');
    expect(await screen.findByText('The page is open again.')).toBeVisible();
    expect(posts).toEqual([{ url: SIGN_IN, body: { do: 'open' } }, { url: SIGN_IN, body: { do: 'again' } }]);
    expect(popoutTerminal).not.toHaveBeenCalled();
  });

  it('opens the page by itself once after a choice in this tab, and not in another one or after a reload', async () => {
    show({ action: { kind: 'account' } });
    fireEvent.click(await screen.findByText('Continue with ChatGPT'));
    await waitFor(() => expect(posts.map(({ url }) => url)).toEqual(['/api/start-account']));
    await settle();
    cleanup();

    posts = [];
    show({ action: signIn('codex') });
    expect(await screen.findByRole('heading', { name: 'Finish signing in in your browser' })).toBeVisible();
    expect(posts).toEqual([{ url: SIGN_IN, body: { do: 'open' } }]);
    cleanup();

    // Another tab, or this one after a reload, has no choice in its memory.
    posts = [];
    signInState = { way: 'browser', run: null };
    show({ action: signIn('codex') });
    expect(await screen.findByRole('button', { name: 'Sign in to ChatGPT' })).toBeEnabled();
    expect(posts).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['for another program', () => noteAccountChoice('claude', 'conv-1')],
    ['for another message', () => noteAccountChoice('chatgpt', 'conv-2')],
    ['for the way window', () => { noteAccountChoice('chatgpt', 'conv-1'); signInState = { way: 'window', run: null }; }],
    ['of more than ten minutes ago', () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 11 * 60_000);
      noteAccountChoice('chatgpt', 'conv-1');
      now.mockRestore();
    }],
  ])('opens nothing by itself after a choice %s', async (_case, choose) => {
    choose();
    show({ action: signIn('codex') });
    expect(await screen.findByRole('button', { name: 'Sign in to ChatGPT' })).toBeEnabled();
    expect(posts).toEqual([]);
    expect(popoutTerminal).not.toHaveBeenCalled();
  });

  it('opens the window where there is no page to open', async () => {
    signInState = { way: 'window', run: null };
    show({ action: signIn('agy') }, { account: 'google' });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Google' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Sign in to Google'));
    expect(posts).toEqual([{ url: SIGN_IN, body: { do: 'window' } }]);
  });

  it('follows the sign-in by itself, and shows the window of a question on a click', async () => {
    signInState = { way: 'browser', run: OPEN_RUN };
    show({ action: signIn('claude') }, { account: 'claude' });
    await screen.findByRole('heading', { name: 'Finish signing in in your browser' });
    signInState = { way: 'browser', run: { ...OPEN_RUN, state: 'asks' } };
    await screen.findByRole('heading', { name: 'Claude needs an answer from you' }, { timeout: 4000 });
    press('Open the window');
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Sign in to Claude'));
    signInState = { way: 'browser', run: { ...OPEN_RUN, state: 'ended' } };
    expect(await screen.findByText('One moment. Overdeck is getting ready.', {}, { timeout: 4000 })).toBeVisible();
    expect(posts).toEqual([{ url: SIGN_IN, body: { do: 'window' } }]);
  });

  it('opens the window of a program without one of the three accounts', async () => {
    show({ action: signIn('grok') }, { account: null });
    press('Sign in');
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('setup', 'Sign in'));
    expect(posts.map(({ url }) => url)).toEqual(['/api/prereqs/terminals/grok']);
  });

  it('goes back to the question with "Use another account"', async () => {
    const waiting = { name: 'conv-1', text: 'A small game', wait: { state: 'needs-you', line: '', action: { kind: 'account' } }, account: 'chatgpt', canChangeAccount: true };
    choice = () => Response.json({ model: 'gpt-6.1-terra', waiting });
    const { client } = show({ action: signIn('codex') });
    fireEvent.click(await screen.findByRole('button', { name: OTHER }));
    await waitFor(() => expect(client.getQueryData(WAITING_START_QUERY_KEY)).toEqual({ waiting }));
    expect(posts).toEqual([{ url: '/api/start-account', body: { account: null, conversation: 'conv-1' } }]);
  });

  it('resumes the conversation once with "Try again"', async () => {
    let reply = (_response: Response) => {};
    resumed = () => new Promise<Response>((resolve) => { reply = resolve; });
    show({ state: 'failed', action: { kind: 'retry' } });
    press('Try again');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled());
    press('Try again');
    reply(Response.json({ name: 'conv-1' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled());
    expect(posts.map(({ url }) => url)).toEqual(['/api/conversations/conv-1/resume']);
  });

  it.each<[string, Partial<ConversationStartWait>, string, string]>([
    ['the install', { action: { kind: 'tool', id: 'codex' } }, '/api/prereqs/installs/', 'Get them now'],
    ['the sign-in', { action: signIn('codex') }, SIGN_IN, 'Sign in to ChatGPT'],
    ['the retry', { state: 'failed', action: { kind: 'retry' } }, '/api/conversations/', 'Try again'],
    ['the change', { state: 'working' }, '/api/start-account', OTHER],
  ])('says in plain words that %s did not work', async (_case, wait, url, button) => {
    failing = url;
    const { container } = show(wait);
    fireEvent.click(await screen.findByRole('button', { name: button }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(container.textContent).not.toMatch(PROGRAMS);
  });

  it('says why a trial does not show a sign-in of the computer, and keeps the way to another account (PAN-8467)', async () => {
    refusedInTrial = true;
    show({ action: signIn('agy') }, { account: 'google' });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Google' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(IN_TRIAL);
    expect(screen.getByRole('button', { name: OTHER })).toBeEnabled();
  });
});
