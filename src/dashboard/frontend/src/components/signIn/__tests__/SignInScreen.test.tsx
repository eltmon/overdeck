/**
 * PAN-7797 WI-4: the sign-in screen with the real tab viewer over a stubbed stream. The list is read every
 * 3 s, so these tests run on fake timers.
 */
import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentRequestRow } from '../../../lib/useDecisions';
import type { BrowserStreamViewProps } from '../../Stage/panes/browser/BrowserStreamView';
import SignInScreen, { SIGN_IN_READ_MS } from '../SignInScreen';

const stream = vi.hoisted(() => ({ props: null as BrowserStreamViewProps | null, sent: [] as Array<{ tabId: string; input: BrowserStreamInput }> }));
const toasts = vi.hoisted(() => ({ plain: vi.fn(), success: vi.fn() }));

vi.mock('sonner', () => ({ toast: Object.assign(toasts.plain, { success: toasts.success }) }));
vi.mock('../../Stage/panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: (props: BrowserStreamViewProps) => {
    stream.props = props;
    useImperativeHandle(props.ref, () => ({
      send: (input: BrowserStreamInput) => (stream.sent.push({ tabId: props.tabId, input }), true),
      pageBoxToLocal: () => null,
      canvas: () => null,
      focusKeyboard: () => {},
      blurKeyboard: () => {},
    }));
    return <div data-testid="stream">{props.tabId}</div>;
  },
}));
vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const GROUP = 'sign-in:PAN-6604';
const row = (id: string, site: string, minute: number): AgentRequestRow => ({
  id,
  kind: 'sign-in',
  agentId: 'agent-pan-6604',
  agentKind: 'agent',
  issueId: 'PAN-6604',
  label: 'agent-pan-6604 · PAN-6604',
  name: site,
  prompt: `To create the ${site} app`,
  tabId: `tab-${site.toLowerCase()}`,
  why: `${site} stays open for hours.`,
  createdAt: `2026-12-28T10:0${minute}:00.000Z`,
  expiresAt: '2026-12-29T10:00:00.000Z',
});
const SLACK = row('request-slack', 'Slack', 1);
const GITHUB = row('request-github', 'GitHub', 2);

let listed: AgentRequestRow[] = [];
let answers: Array<{ url: string; body: unknown }> = [];
let answerStatus = 200;
const onClose = vi.fn();

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function open(rows: AgentRequestRow[]) {
  listed = rows;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><SignInScreen groupId={GROUP} onClose={onClose} /></QueryClientProvider>);
  await settle(10);
}

const control = (controller: 'you' | 'unclaimed' | 'agent') =>
  act(() => stream.props!.onControl?.({ type: 'control', canOperate: true, controller, agent: null, generation: 1, dialog: null } as unknown as Extract<BrowserViewerOutput, { type: 'control' }>));
const taken = (tabId: string) => stream.sent.filter((sent) => sent.tabId === tabId && sent.input.type === 'takeControl').length;

beforeEach(() => {
  vi.useFakeTimers();
  stream.props = null;
  stream.sent = [];
  answers = [];
  answerStatus = 200;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      answers.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(answerStatus === 200 ? {} : { error: 'no such request' }, { status: answerStatus });
    }
    if (url === '/api/agent-requests') return Response.json({ requests: listed });
    return new Response('{}', { status: 500 });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SignInScreen', () => {
  it('says which site, for whom, why, and that the page is in the browser of Overdeck', async () => {
    await open([SLACK]);
    expect(screen.getByRole('heading', { name: 'Sign in to Slack for PAN-6604' })).toBeInTheDocument();
    expect(screen.getByText('To create the Slack app')).toBeInTheDocument();
    expect(screen.getByText('Why there: Slack stays open for hours.')).toBeInTheDocument();
    expect(screen.getByText("This is Overdeck's browser. A sign-in in your own Chrome does not reach the agent.")).toBeInTheDocument();
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-slack');
    expect(screen.queryByRole('group', { name: 'Sites' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to tabs' })).toBeNull();
  });

  it('takes control once, after the first control message says that someone else has the tab', async () => {
    await open([SLACK]);
    expect(taken('tab-slack')).toBe(0);
    control('agent');
    expect(taken('tab-slack')).toBe(1);
    control('you');
    control('agent');
    expect(taken('tab-slack')).toBe(1);
  });

  it('does not take control when the first control message says that this viewer has it', async () => {
    await open([SLACK]);
    control('you');
    control('unclaimed');
    expect(taken('tab-slack')).toBe(0);
  });

  it('shows two sign-ins oldest first, the second when the first left the list, and closes when none is left', async () => {
    await open([GITHUB, SLACK]);
    expect(screen.getAllByRole('button', { name: /^(Slack|GitHub)$/ }).map((button) => button.textContent)).toEqual(['Slack', 'GitHub']);
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-slack');

    fireEvent.click(screen.getByRole('button', { name: 'GitHub' }));
    expect(screen.getByRole('heading', { name: 'Sign in to GitHub for PAN-6604' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Slack' }));

    listed = [GITHUB];
    await settle(SIGN_IN_READ_MS);
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-github');
    expect(onClose).not.toHaveBeenCalled();

    listed = [];
    await settle(SIGN_IN_READ_MS);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(toasts.success).toHaveBeenCalledExactlyOnceWith('Signed in. The agent goes on.');
  });

  it('reads the list again at once when it loses control', async () => {
    await open([SLACK]);
    control('you');
    listed = [];
    control('unclaimed');
    await settle(10);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the window the page opened, in control, and the first page again when that window is gone', async () => {
    await open([SLACK]);
    control('you');
    act(() => stream.props!.onOutput?.({ type: 'popup', tabId: 'tab-window' } as BrowserViewerOutput));
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-window');
    control('unclaimed');
    expect(taken('tab-window')).toBe(1);

    act(() => stream.props!.onGone?.());
    await settle(10);
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-slack');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('goes back to the first page by hand while the window stays open', async () => {
    await open([SLACK]);
    act(() => stream.props!.onOutput?.({ type: 'popup', tabId: 'tab-window' } as BrowserViewerOutput));
    fireEvent.click(screen.getByRole('button', { name: 'Back to the first page' }));
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-slack');
  });

  it('says that the page was closed when the tab itself is gone', async () => {
    await open([SLACK]);
    listed = [];
    act(() => stream.props!.onGone?.());
    await settle(10);
    expect(toasts.plain).toHaveBeenCalledExactlyOnceWith('The page was closed.');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks for a new page once when the tab was lost, and shows the one the list then names', async () => {
    await open([SLACK]);
    listed = [{ ...SLACK, tabId: 'tab-again' }];
    act(() => stream.props!.onGone?.());
    await settle(10);
    expect(answers).toEqual([{ url: '/api/agent-requests/request-slack/sign-in/open', body: {} }]);
    expect(screen.getByTestId('stream')).toHaveTextContent('tab-again');
    control('unclaimed');
    expect(taken('tab-again')).toBe(1);

    listed = [];
    await settle(SIGN_IN_READ_MS);
    expect(toasts.success).toHaveBeenCalledExactlyOnceWith('Signed in. The agent goes on.');
  });

  it('says why a lost page could not be opened again, and stays open', async () => {
    await open([SLACK]);
    answerStatus = 409;
    act(() => stream.props!.onGone?.());
    await settle(10);
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 409: no such request');
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['Done', 'done', () => expect(toasts.success).toHaveBeenCalledWith('Signed in. The agent goes on.')],
    ['Decline', 'declined', () => expect(toasts.plain).toHaveBeenCalledWith('Declined. The agent gets the answer.')],
  ] as const)('%s sends its outcome and closes', async (name, outcome, said) => {
    await open([SLACK]);
    listed = [];
    fireEvent.click(screen.getByRole('button', { name }));
    await settle(10);
    expect(answers).toEqual([{ url: '/api/agent-requests/request-slack/sign-in', body: { outcome } }]);
    said();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows why an answer failed and stays open', async () => {
    await open([SLACK]);
    answerStatus = 500;
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await settle(10);
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 500: no such request');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closing it by hand answers nothing', async () => {
    await open([SLACK]);
    fireEvent.click(screen.getByRole('button', { name: 'Close and sign in later' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(answers).toEqual([]);
    expect(toasts.plain).not.toHaveBeenCalled();
  });

  it('closes with a word when the entry it was opened for is not waiting any more', async () => {
    await open([]);
    expect(toasts.plain).toHaveBeenCalledExactlyOnceWith('This sign-in is not waiting any more.');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
