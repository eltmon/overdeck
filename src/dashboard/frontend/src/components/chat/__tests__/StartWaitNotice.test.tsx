/** PAN-8169 WI-4: one line, and one button for what only a person can do. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStartWait, SignInRun, SignInState } from '@overdeck/contracts';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { noteAccountChoice } from '../../../lib/signIn';
import { StartWaitNotice } from '../StartWaitNotice';

const popoutTerminal = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/popoutTerminal', () => ({ popoutTerminal }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));
const native = vi.hoisted(() => ({ on: false }));
vi.mock('../../../lib/nativeShell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/nativeShell')>()),
  isNativeShell: () => native.on,
}));

const idle = { block: null, job: { state: 'idle' } };
const targets = Object.fromEntries(['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy'].map((id) => [id, idle]));
let posts: string[];
let offered: string[];
let signIn: SignInState;
let does: string[];
let codes: string[];
let answerToCode: () => Response;
const SIGN_IN = '/api/conversations/fresh/sign-in';
const LINE = 'Your message goes out as soon as you are signed in';
const wait = (terminal = 'claude', label = 'Sign in to Claude'): ConversationStartWait => ({ state: 'needs-you', line: LINE, action: { kind: 'sign-in', terminal, label } });
const runIn = (way: SignInState['way'], run: Partial<SignInRun> = {}): SignInState => ({ way, run: { state: 'open', offline: false, page: null, codeSent: false, ...run } });
const PAGE = { address: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' };
const PASTE_PAGE = { address: `https://claude.ai/oauth/authorize?state=${'a'.repeat(300)}`, code: null };
const ASKS_FOR_CODE = 'Open this page, sign in, and copy the code:claude.aiType in the code from the pageGo onGet a new code';

beforeEach(() => {
  native.on = false;
  posts = [];
  does = [];
  codes = [];
  answerToCode = () => Response.json(signIn = runIn('paste', { codeSent: true }));
  signIn = { way: 'browser', run: null };
  noteAccountChoice(null);
  offered = ['claude', 'chatgpt', 'google'];
  popoutTerminal.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push(url);
      if (url === SIGN_IN) {
        const { do: action, code } = JSON.parse(String(init.body)) as { do: string; code?: string };
        does.push(action);
        if (code !== undefined) {
          codes.push(code);
          return answerToCode();
        }
        if (action === 'window') return Response.json({ ...signIn, sessionName: 'reauth-1' });
        signIn = runIn(signIn.way);
        return Response.json(signIn);
      }
      if (url.startsWith('/api/prereqs/terminals/')) return Response.json({ sessionName: 'setup-claude' });
      if (url.startsWith('/api/prereqs/installs/')) {
        return Response.json({ block: null, job: { state: 'running', trigger: 'button', startedAt: '', detail: null, missing: null } });
      }
      if (url === '/api/start-account') return Response.json({ model: 'gemini-4-carbon', waiting: null });
      return Response.json({ name: 'fresh' });
    }
    if (url === SIGN_IN) return Response.json(signIn);
    if (url === '/api/prerequisites') return Response.json({ checks: [], startAccount: { account: null, signedIn: false, asks: true, offered } });
    return Response.json(url === '/api/prereqs/installs' ? { starting: false, targets } : {});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let client: QueryClient;

function show(wait: ConversationStartWait, conversation: Partial<Conversation> = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StartWaitNotice conversation={{ name: 'fresh', ...conversation } as Conversation} wait={wait} />
    </QueryClientProvider>,
  );
}

describe('StartWaitNotice', () => {
  it.each(['starting', 'working'] as const)('shows only the line while Overdeck is %s', (state) => {
    show({ state, line: 'Installing Claude Code, about 2 minutes', action: null });
    expect(screen.getByRole('status')).toHaveTextContent(/^Installing Claude Code, about 2 minutes$/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens the page of the sign-in, and no window', async () => {
    show(wait());
    expect(screen.getByRole('status')).toHaveTextContent(LINE);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }));
    expect(await screen.findByText('Finish signing in in your browser.')).toBeVisible();
    expect(screen.getByRole('status')).not.toHaveTextContent(LINE);
    fireEvent.click(screen.getByRole('button', { name: 'Open the page again' }));
    await waitFor(() => expect(does).toEqual(['open', 'again']));
    expect(popoutTerminal).not.toHaveBeenCalled();
  });

  it.each<[string, SignInState, string, string | null]>([
    ['a code', runIn('code', { page: PAGE }), `Open this page and type in this code:${PAGE.address}${PAGE.code}Get a new code`, 'again'],
    ['a code that is not there yet', runIn('code'), 'One moment.Get a new code', 'again'],
    ['a code from the page that is not wanted yet', runIn('paste'), 'One moment.Get a new code', 'again'],
    ['a code that did not work', runIn('paste', { state: 'failed', codeSent: true }), 'This code did not work.Get a new code', 'again'],
    ['a question', runIn('browser', { state: 'asks' }), 'It needs an answer from you.Open the window', 'window'],
    ['a refusal', runIn('browser', { state: 'failed' }), 'The sign-in did not work.Open the page again', 'again'],
    ['ten minutes', runIn('browser', { state: 'timed-out' }), 'Nothing came back from your browser.Open the page again', 'again'],
    ['no network', runIn('browser', { offline: true }), 'Finish signing in in your browser.Open the page againThere is no internet connection right now. When it is back, open the page again.', 'again'],
    ['the end', runIn('browser', { state: 'ended' }), 'One moment.', null],
  ])('shows one line and one button for %s', async (_case, state, text, action) => {
    signIn = state;
    show(wait('codex', 'Sign in to ChatGPT'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(text));
    if (action === null) return expect(screen.queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(does).toEqual([action]));
    await waitFor(() => expect(popoutTerminal.mock.calls).toEqual(action === 'window' ? [['reauth-1', 'Sign in to ChatGPT']] : []));
  });

  describe('with a code from the page', () => {
    const notice = () => screen.getByRole('status').textContent;
    const typeIn = async (code: string) => {
      fireEvent.change(await screen.findByRole('textbox', { name: 'Type in the code from the page' }), { target: { value: code } });
      fireEvent.click(screen.getByRole('button', { name: 'Go on' }));
    };
    beforeEach(() => { signIn = runIn('paste', { page: PASTE_PAGE }); });

    it('shows the link and the field, hands the code over and keeps nothing of it', async () => {
      const { container } = show(wait());
      await waitFor(() => expect(notice()).toBe(ASKS_FOR_CODE));
      expect(screen.getByRole('link')).toHaveAttribute('href', PASTE_PAGE.address);
      expect(screen.getByRole('link')).toHaveAttribute('target', '_blank');
      await typeIn(' made-up#code ');
      await waitFor(() => expect(notice()).toBe('One moment.Get a new code'));
      expect([does, codes]).toEqual([['code'], ['made-up#code']]);
      const kept = JSON.stringify([
        client.getQueryCache().getAll().map(({ queryKey, state }) => [queryKey, state]),
        client.getMutationCache().getAll().map(({ options, state }) => [options, state]),
      ]);
      expect(kept).toContain('paste');
      expect(kept + container.innerHTML).not.toContain('made-up');
      expect(popoutTerminal).not.toHaveBeenCalled();
    });

    it('says that a text is no code and keeps the field, until the next click', async () => {
      answerToCode = () => Response.json({ error: 'This is not a code', code: 'not-a-code' }, { status: 400 });
      show(wait());
      await typeIn('two words');
      expect(await screen.findByRole('alert')).toHaveTextContent(/^This code did not work\.$/);
      expect(screen.getByRole('textbox')).toHaveValue('');
      fireEvent.click(screen.getByRole('button', { name: 'Get a new code' }));
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(does).toEqual(['code', 'again']);
    });

    it('reads the state again when no program wants a code any more', async () => {
      answerToCode = () => {
        signIn = runIn('paste', { state: 'timed-out' });
        return Response.json({ error: 'No sign-in waits for a code', code: 'no-code-wanted' }, { status: 409 });
      };
      show(wait());
      await typeIn('made-up#code');
      await waitFor(() => expect(notice()).toBe('Nothing came back from your browser.Get a new code'));
    });

    it.each([['a refusal', () => Response.json({ code: 'person-only' }, { status: 403 })], ['no answer', () => { throw new Error('offline'); }]])('says that the click did not work after %s', async (_case, answer) => {
      answerToCode = answer;
      show(wait());
      await typeIn('made-up#code');
      expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
      expect(screen.getByRole('textbox')).toBeVisible();
    });

    it.each([['before a run', null], ['with a run', { page: PASTE_PAGE }]])('keeps the line of a linked conversation, %s', async (_case, run) => {
      signIn = run ? runIn('paste', run) : { way: 'paste', run: null };
      show(wait(), { origin: 'linked' });
      await waitFor(() => expect(client.getQueryCache().getAll().map(({ state }) => state.data)).toContainEqual(signIn));
      expect(notice()).toBe(LINE);
      expect([screen.queryByRole('link'), screen.queryByRole('textbox'), screen.queryByRole('button')]).toEqual([null, null, null]);
    });
  });

  it('opens the page by itself after the account was chosen here', async () => {
    noteAccountChoice('google', 'fresh');
    show(wait('agy', 'Sign in to Google'));
    expect(await screen.findByText('Finish signing in in your browser.')).toBeVisible();
    expect(does).toEqual(['open']);
  });

  it('opens the window of a program without a page of its own', async () => {
    show(wait('grok', 'Sign in to Grok'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Grok' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('setup-claude', 'Sign in to Grok'));
    expect(posts).toEqual(['/api/prereqs/terminals/grok']);
  });

  it('signs a linked machine in with a link and a code, and opens no window of it', async () => {
    signIn = { way: 'code', run: null };
    show(wait('codex', 'Sign in to ChatGPT'), { origin: 'linked' });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to ChatGPT' }));
    expect(await screen.findByRole('button', { name: 'Get a new code' })).toBeVisible();
    cleanup();
    signIn = runIn('code', { state: 'asks' });
    show(wait('codex', 'Sign in to ChatGPT'), { origin: 'linked' });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(`${LINE}Get a new code`));
  });

  it.each([['codex', 'Install'], ['agy', 'Set up']])('installs %s, which Overdeck installs, once', async (id, name) => {
    show({ state: 'needs-you', line: 'It is not installed yet', action: { kind: 'tool', id } });
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(posts).toEqual([`/api/prereqs/installs/${id}`]));
  });

  it.each([
    ['kimi', 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'],
    ['omp', 'https://github.com/can1357/oh-my-pi'],
    ['muse', 'https://dev.meta.ai/docs/muse-code'],
    ['grok', 'https://x.ai/cli'],
    ['prime-agent', 'https://www.npmjs.com/package/prime-agent'],
  ])('links the page of %s, which Overdeck does not install', (id, url) => {
    show({ state: 'needs-you', line: 'It is not installed yet', action: { kind: 'tool', id } });
    expect(screen.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', url);
  });

  it('offers the accounts that work here, and sends the one that was pressed', async () => {
    offered = ['claude', 'google'];
    show({ state: 'needs-you', line: 'Which account do you have?', action: { kind: 'account' } });
    await waitFor(() => expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Continue with Claude', 'Continue with Google']));
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await waitFor(() => expect(posts).toEqual(['/api/start-account']));
    expect(vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/start-account')![1]!.body).toBe('{"account":"google","conversation":"fresh"}');
  });

  it('tries again through the resume door', async () => {
    show({ state: 'failed', line: 'Claude Code did not start', action: { kind: 'retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts).toEqual(['/api/conversations/fresh/resume']));
  });

  it('opens and closes the details of a failed start, and copies them (PAN-8476)', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const spawnError = 'Codex app-server session exited before readiness.\n\nError loading config.toml: line 9';
    show({ state: 'failed', line: 'Codex did not start, because it cannot read its settings file.', action: { kind: 'retry' } }, { spawnError });
    const details = screen.getByLabelText('Details of the failed start');
    expect(details).not.toBeVisible();
    const button = screen.getByRole('button', { name: 'Show details' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(details).toBeVisible();
    expect(details.textContent).toBe(spawnError);
    fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(writeText).toHaveBeenCalledWith(spawnError);
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(details).not.toBeVisible();
  });

  it.each([
    ['nobody knows more', { state: 'failed', line: 'Codex did not start' }, null],
    ['the line says it all', { state: 'failed', line: 'It is not clear' }, 'It is not clear'],
    ['it did not fail', { state: 'starting', line: 'Starting Codex' }, 'an old error'],
  ] as const)('has no details when %s', (_case, { state, line }, spawnError) => {
    show({ state, line, action: null }, { spawnError });
    expect(screen.queryByRole('button', { name: 'Show details' })).toBeNull();
  });

  it('links the place of a missing key', () => {
    show({ state: 'needs-you', line: 'OpenRouter needs an API key', action: { kind: 'settings', path: 'Settings → Providers → OpenRouter' } });
    expect(screen.getByRole('status')).toHaveTextContent('OpenRouter needs an API key');
    expect(screen.getByRole('status')).toHaveTextContent('Settings → Providers → OpenRouter');
    expect(screen.getByRole('status').querySelector('a, button')).not.toBeNull();
  });

  it.each([
    ['a linked machine', () => {}, { origin: 'linked' } as Partial<Conversation>],
    ['the phone app', () => { native.on = true; }, {}],
  ])('offers on %s only what works there', async (_case, prepare, conversation) => {
    prepare();
    signIn = { way: 'window', run: null };
    show(wait(), conversation);
    // The linked machine says that it has only a window; the phone app does not ask.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === SIGN_IN)).toBe(!native.on));
    await new Promise((resolve) => setTimeout(resolve));
    expect(screen.getByRole('status').textContent).toBe(LINE);
    cleanup();
    show({ state: 'needs-you', line: 'Which account do you have?', action: { kind: 'account' } }, conversation);
    expect(screen.getByRole('status')).toHaveTextContent(/^Which account do you have\?$/);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/prerequisites')).toBe(false);
    cleanup();
    show({ state: 'failed', line: 'Claude Code did not start', action: { kind: 'retry' } }, conversation);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
