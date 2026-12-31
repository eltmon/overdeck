/** PAN-8315 WI-4: the answer screen, its one button, and its plain words for a failure. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../../../lib/connectionState';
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
  const prerequisites = () => Response.json({
    platform: 'linux', allRequiredFound: true, checks: [], backend: { available: true },
    codingAgents: { state: 'needs-sign-in', defaultModel: null, defaultHarness: null, signInHarness: null, agents: [program] },
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const own = answers[`${init?.method ?? 'GET'} ${url}`];
    if (own) return own();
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
    await button('Choose your account');
  });

  it('opens the sign-in window of the program that the first message goes to', async () => {
    answers['POST /api/prereqs/terminals/claude'] = () => Response.json({ sessionName: 'auth-1' });
    show();
    fireEvent.click(await button('Choose your account'));
    await waitFor(() => expect(popout).toHaveBeenCalledWith('auth-1', 'Sign in to your account'));
  });

  it('says plainly that the window did not open', async () => {
    answers['POST /api/prereqs/terminals/claude'] = () => Response.json({ error: RAW }, { status: 500 });
    show();
    fireEvent.click(await button('Choose your account'));
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    expect(popout).not.toHaveBeenCalled();
  });

  it('gets a missing program first and opens nothing by itself; then the button opens the window', async () => {
    program = { ...program, installed: false, signIn: 'unchecked', signInCommands: [] };
    answers['POST /api/prereqs/installs/claude'] = () => { targets = { ...targets, claude: running }; return Response.json(running); };
    answers['POST /api/prereqs/terminals/claude'] = () => Response.json({ sessionName: 'auth-1' });
    const client = show();
    fireEvent.click(await button('Choose your account'));
    expect(await screen.findByText('Overdeck gets what your account needs. This takes a minute.')).toBeVisible();
    expect(await button('Choose your account')).toBeDisabled();

    targets = { ...targets, claude: idle };
    program = { ...program, installed: true, signIn: 'missing', signInCommands: ['claude'] };
    await act(() => client.invalidateQueries({ queryKey: ['setup-installs'] }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose your account' })).toBeEnabled());
    await waitFor(() => expect(client.getQueryData<{ codingAgents: { agents: { installed: boolean }[] } }>(['prerequisites'])!.codingAgents.agents[0]!.installed).toBe(true));
    expect(popout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Choose your account' }));
    await waitFor(() => expect(popout).toHaveBeenCalledTimes(1));
  });

  it('says plainly that the install failed, and tries again on a click', async () => {
    program = { ...program, installed: false, signIn: 'unchecked', signInCommands: [] };
    targets = { ...targets, claude: failed };
    answers['POST /api/prereqs/installs/claude'] = () => Response.json({}, { status: 500 });
    show();
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    fireEvent.click(await button('Choose your account'));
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

  it('goes back to the box when the account is there', async () => {
    program = { ...program, signIn: 'ok', signInCommands: [] };
    show();
    await waitFor(() => expect(step('Sign in to your account').getByText('Done')).toBeVisible());
    fireEvent.click(await button('Say what you want to make'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('changes a step without a reload, and gets a failed part again', async () => {
    targets = { ...targets, tools: failed };
    answers['POST /api/prereqs/installs/tools'] = () => { targets = { ...targets, tools: idle }; return Response.json(running); };
    show();
    await waitFor(() => expect(step('Overdeck has its parts').getByText('Did not work')).toBeVisible());
    fireEvent.click(step('Overdeck has its parts').getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(step('Overdeck has its parts').getByText('Done')).toBeVisible());
    expect(step('Sign in to your account').getByText('Next')).toBeVisible();
  });
});
