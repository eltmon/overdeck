/** PAN-8315 WI-4: the answer screen, its one button, and its plain words for a failure. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignInState, StartAccountReport } from '@overdeck/contracts';
import { useConnectionState } from '../../../../lib/connectionState';
import { noteAccountChoice } from '../../../../lib/signIn';
import { useDashboardStore } from '../../../../lib/store';
import { HelpAnswer } from '../HelpAnswer';

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
const { popout } = vi.hoisted(() => ({ popout: vi.fn() }));
vi.mock('../../../../lib/popoutTerminal', () => ({ popoutTerminal: popout }));

const RAW = 'curl https://x | sh: exit 1';
const idle = { block: null, job: { state: 'idle' } };
const failed = { block: null, job: { state: 'failed', trigger: 'button', startedAt: '', finishedAt: '', message: RAW } };
const running = { block: null, job: { state: 'running', trigger: 'button', startedAt: '', detail: RAW, missing: null } };

let program: Record<string, unknown>;
let targets: Record<string, unknown>;
let answers: Record<string, () => Response>;
let defaultHarness: string | null;
let signIn: SignInState;
const OPEN_RUN = { state: 'open', offline: false, page: null, codeSent: false } as const;
let startAccount: Partial<StartAccountReport> | undefined;
const onBack = vi.fn();

const sent = (method: string) => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === method).map(([url]) => String(url));
const button = (name: string) => screen.findByRole('button', { name });
const step = (label: string) => within(screen.getByText(label).closest('li')!);

function show(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><HelpAnswer asked="Can you help me set you up?" onBack={onBack} /></QueryClientProvider>);
  return client;
}

beforeEach(() => {
  onBack.mockClear();
  popout.mockClear();
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false, hasSnapshot: true, reconnect: null });
  useDashboardStore.setState({ shutdown: null });
  program = { harness: 'claude-code', prerequisiteId: 'claude', installed: true, signIn: 'missing', signInCommands: ['claude'] };
  targets = { tools: idle, herdr: idle, tmux: idle, claude: idle };
  answers = {};
  defaultHarness = null;
  startAccount = undefined;
  signIn = { way: 'browser', run: null };
  noteAccountChoice(null);
  const prerequisites = () => Response.json({
    platform: 'linux', allRequiredFound: true, checks: [], backend: { available: true }, startAccount,
    codingAgents: { state: 'needs-sign-in', defaultModel: null, defaultHarness, signInHarness: null, agents: [program] },
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const own = answers[`${init?.method ?? 'GET'} ${url}`];
    if (own) return own();
    if (url.startsWith('/api/sign-in/')) {
      const action = init?.body && (JSON.parse(String(init.body)) as { do: string }).do;
      if (action === 'window') return Response.json({ ...signIn, sessionName: 'reauth-1' });
      if (action) signIn = { ...signIn, run: action === 'stop' ? null : OPEN_RUN };
      return Response.json(signIn);
    }
    if (url.startsWith('/api/prerequisites')) return prerequisites();
    if (url === '/api/prereqs/installs') return Response.json({ starting: false, targets });
    if (url === '/api/disk-alert') return Response.json({ level: 'ok' });
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  }));
});
afterEach(() => {
  expect(document.body.textContent).not.toContain('curl');
  vi.unstubAllGlobals();
});

describe('HelpAnswer', () => {
  it('repeats the sentence, says yes, and has the focus', async () => {
    show();
    expect(screen.getByText('Can you help me set you up?')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Yes. I am already doing it.' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Show everything' })).toBeNull();
    await button('Sign in to Claude');
  });

  it('signs in in the browser, and shows the steps again after it', async () => {
    show();
    fireEvent.click(await button('Sign in to Claude'));
    expect(await screen.findByRole('heading', { name: 'Finish signing in in your browser' })).toHaveFocus();
    expect(screen.getByText("You sign in on Claude's own page. Overdeck never sees your password. After that, you say what you want to make.")).toBeVisible();
    expect(screen.getByText('Can you help me set you up?')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/saved/);

    signIn = { way: 'browser', run: { ...OPEN_RUN, state: 'ended' } };
    program = { ...program, signIn: 'ok', signInCommands: [] };
    await waitFor(() => expect(step('Sign in to your account').getByText('Done')).toBeVisible(), { timeout: 4000 });
    await button('Say what you want to make');
    expect(popout).not.toHaveBeenCalled();
    expect(sent('POST')).toEqual(['/api/sign-in/claude']);
  });

  it('ends the sign-in with "Use another account", and asks the question', async () => {
    signIn = { way: 'browser', run: OPEN_RUN };
    show();
    fireEvent.click(await button('Use another account'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
    await waitFor(() => expect(signIn.run).toBeNull());
    fireEvent.click(await button('Go back'));
    await button('Sign in to Claude');
  });

  it('opens the window where there is no page to open, and sees the sign-in in it', async () => {
    signIn = { way: 'window', run: null };
    show();
    fireEvent.click(await button('Sign in to Claude'));
    await waitFor(() => expect(popout).toHaveBeenCalledWith('reauth-1', 'Sign in to Claude'));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain('/api/prerequisites?refresh=1'));
    expect(screen.getByRole('heading', { name: 'Yes. I am already doing it.' })).toBeVisible();
  });

  it('says plainly that the sign-in did not start', async () => {
    answers['POST /api/sign-in/claude'] = () => Response.json({ error: RAW }, { status: 500 });
    show();
    fireEvent.click(await button('Sign in to Claude'));
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    expect(popout).not.toHaveBeenCalled();
  });

  it('gets a missing program first and opens nothing by itself; then the button opens the page', async () => {
    program = { ...program, installed: false, signIn: 'unchecked', signInCommands: [] };
    answers['POST /api/prereqs/installs/claude'] = () => { targets = { ...targets, claude: running }; return Response.json(running); };
    const client = show();
    fireEvent.click(await button('Sign in to Claude'));
    expect(await screen.findByText('Overdeck gets what your account needs. This takes a minute.')).toBeVisible();
    expect(await button('Sign in to Claude')).toBeDisabled();

    targets = { ...targets, claude: idle };
    program = { ...program, installed: true, signIn: 'missing', signInCommands: ['claude'] };
    await act(() => client.invalidateQueries({ queryKey: ['setup-installs'] }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeEnabled());
    await waitFor(() => expect(client.getQueryData<{ codingAgents: { agents: { installed: boolean }[] } }>(['prerequisites'])!.codingAgents.agents[0]!.installed).toBe(true));
    expect(sent('POST')).toEqual(['/api/prereqs/installs/claude']);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }));
    await screen.findByRole('heading', { name: 'Finish signing in in your browser' });
    expect(popout).not.toHaveBeenCalled();
  });

  it('says plainly that the install failed, and tries again on a click', async () => {
    program = { ...program, installed: false, signIn: 'unchecked', signInCommands: [] };
    targets = { ...targets, claude: failed };
    answers['POST /api/prereqs/installs/claude'] = () => Response.json({}, { status: 500 });
    show();
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    fireEvent.click(await button('Sign in to Claude'));
    await waitFor(() => expect(sent('POST')).toEqual(['/api/prereqs/installs/claude']));
  });

  it.each<[string, () => void]>([
    ['has no sign-in window', () => { program = { ...program, prerequisiteId: 'opencode', installed: false, signIn: 'unchecked' }; }],
    ['needs a key', () => { program = { ...program, prerequisiteId: 'pi', signInCommands: [] }; }],
    ['has no build for this system', () => {
      program = { ...program, installed: false, signIn: 'unchecked' };
      targets = { ...targets, claude: { block: 'unsupported-platform', job: { state: 'idle' } } };
    }],
  ])('offers the full Overdeck when the program %s', async (_name, change) => {
    change();
    answers['PUT /api/home-view'] = () => Response.json({ error: RAW }, { status: 500 });
    show();
    fireEvent.click(await button('Show everything'));
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    expect(sent('PUT')).toEqual(['/api/home-view']);
  });

  it('goes back without a sign-in, and has no second way back when the blue button leads there', async () => {
    show();
    fireEvent.click(await button('Go back'));
    expect(onBack).toHaveBeenCalledTimes(1);
    targets = { ...targets, tools: running };
    show();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Say what you want to make' })).toHaveLength(1));
    expect(screen.getAllByRole('button', { name: 'Go back' })).toHaveLength(1);
  });

  it.each([['codex', 'codex', 'Sign in to ChatGPT'], ['antigravity', 'agy', 'Sign in to Google'], ['pi', 'pi', 'Sign in']])(
    'names the account of %s, which it opens', async (harness, prerequisiteId, label) => {
      program = { ...program, harness, prerequisiteId };
      defaultHarness = harness;
      show();
      await button(label);
    },
  );

  it('opens the question without a saved sentence, and comes back with the chosen account', async () => {
    const offered = ['claude', 'chatgpt', 'google'] as const;
    startAccount = { account: null, signedIn: false, asks: true, offered };
    answers['POST /api/start-account'] = () => {
      startAccount = { account: 'google', signedIn: false, asks: false, offered };
      program = { harness: 'antigravity', prerequisiteId: 'agy', installed: false, signIn: 'unchecked', signInCommands: [] };
      return Response.json({ model: 'gemini-4-carbon', waiting: null });
    };
    answers['POST /api/prereqs/installs/agy'] = () => Response.json(running);
    targets = { ...targets, agy: idle };
    const client = show();
    fireEvent.click(await button('Choose your account'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
    expect(document.body.textContent).not.toMatch(/Your message is saved|Can you help me/);
    fireEvent.click(await button('Go back'));
    fireEvent.click(await button('Choose your account'));
    fireEvent.click(await screen.findByText('Continue with Google'));
    await button('Sign in to Google');
    const post = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/start-account')!;
    expect(post[1]!.body).toBe('{"account":"google"}');

    fireEvent.click(await button('Use another account'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Which account do you have?');
    fireEvent.click(await button('Go back'));
    targets = { ...targets, agy: running };
    fireEvent.click(await button('Sign in to Google'));
    await waitFor(() => expect(sent('POST')).toEqual(['/api/start-account', '/api/prereqs/installs/agy']));
    expect(await screen.findByText('Overdeck gets what your account needs. This takes a minute.')).toBeVisible();

    // The click on "Continue with Google" still counts once the program is there.
    program = { ...program, installed: true, signIn: 'missing', signInCommands: ['agy'] };
    await act(() => client.invalidateQueries({ queryKey: ['prerequisites'] }));
    await screen.findByRole('heading', { name: 'Finish signing in in your browser' });
    expect(sent('POST')).toEqual(['/api/start-account', '/api/prereqs/installs/agy', '/api/sign-in/agy']);
    expect(popout).not.toHaveBeenCalled();
  });

  it('goes back to the box when the account is there', async () => {
    program = { ...program, signIn: 'ok', signInCommands: [] };
    show();
    await waitFor(() => expect(step('Sign in to your account').getByText('Done')).toBeVisible());
    fireEvent.click(await button('Say what you want to make'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('keeps the button of a lost connection, which no step has', async () => {
    useConnectionState.setState({ serverReachable: false });
    show();
    expect(within(screen.getByRole('status')).getByRole('button', { name: 'Try again' })).toBeVisible();
    await button('Sign in to Claude');
  });

  it('changes a step without a reload, and gets a failed part again', async () => {
    targets = { ...targets, tools: failed };
    answers['POST /api/prereqs/installs/tools'] = () => { targets = { ...targets, tools: idle }; return Response.json(running); };
    show();
    await waitFor(() => expect(step('Overdeck has its parts').getByText('Did not work')).toBeVisible());
    // The line below says it too, but the button stands only in the step.
    expect(screen.getByRole('status')).toHaveTextContent(/^One part of Overdeck did not arrive\. It is not your fault\.$/);
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    fireEvent.click(step('Overdeck has its parts').getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(step('Overdeck has its parts').getByText('Done')).toBeVisible());
    expect(step('Sign in to your account').getByText('Next')).toBeVisible();
  });
});
