/** PAN-8220 (WI-1): the dialog that a Needs-you item without a page opens. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { connectionBreakDecisions, fleetDecisions, type ConnectionBreakSnapshot, type PendingInputSubject } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { useConnectionState } from '../../../lib/connectionState';
import { useNeedsYouDialogStore } from '../../../lib/needsYouDialogStore';
import { registerDrawerHost } from '../../../lib/openIssue';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import { requestSettingsSection } from '../../../lib/settingsSection';
import { useDashboardStore } from '../../../lib/store';
import type { Decision } from '../../../lib/useDecisions';
import { FEED_DECISIONS } from '../../../test-utils/needsYouDecisions';
import { DialogProvider } from '../../DialogProvider';

const useList = create<{ items: NeedsYouItem[]; dismissed: NeedsYouItem[] }>(() => ({ items: [], dismissed: [] }));
const popoutTerminal = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/selectors/needsYou', async (importOriginal) => ({ ...(await importOriginal<object>()), useNeedsYou: () => useList() }));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({ ...(await importOriginal<object>()), useDecisions: () => [] }));
vi.mock('../../TerminalPanel', () => ({ popoutTerminal }));
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { buildNeedsYouItems } from '../../../lib/selectors/needsYou';
import { NeedsYouDialogHost } from '../NeedsYouDialogHost';

function list(sources: { subjects?: PendingInputSubject[]; decisions?: Decision[] }): NeedsYouItem {
  const items = buildNeedsYouItems({
    subjects: sources.subjects ?? [],
    decisions: sources.decisions ?? [],
    resolution: { answeredToolUseIds: new Set(), dismissedSubjectIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedPlanSubjectIds: new Set() },
    derived: {},
    flywheelRows: [],
    issueTitles: new Map(),
    projectOf: { issue: () => undefined, conversation: () => undefined } as never,
  });
  act(() => useList.setState({ items, dismissed: [] }));
  return items[0]!;
}

function press(sources: Parameters<typeof list>[0]): HTMLElement {
  const item = list(sources);
  act(() => item.open());
  return screen.getByRole('dialog', { name: item.title });
}

const gone = () => expect(screen.queryByRole('dialog')).toBeNull();

let unregister = () => {};
beforeEach(() => {
  useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  popoutTerminal.mockClear();
  unregister = registerDrawerHost();
  useNeedsYouDialogStore.getState().close();
  useList.setState({ items: [], dismissed: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><NeedsYouDialogHost /></DialogProvider></QueryClientProvider>);
});
afterEach(() => {
  unregister();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useDashboardStore.setState({ agentsById: {} });
  window.history.replaceState(null, '', '/');
});

const CARDS = [
  ['diskCritical', 'disk-alert-card'],
  ['machineUnreachable', 'unreachable-machine-card'],
  ['harnessUpdateFailed', 'harness-update-card'],
  ['planHomeDrift', 'plan-home-drift-card'],
  ['githubAppIncomplete', 'github-app-card'],
  ['mcpSignIn', 'mcp-sign-in-card'],
  ['connectorRequest', 'connector-request-card'],
  ['connectorConnected', 'connector-notice-card'],
  ['budgetHold', 'budget-hold-card'],
  ['awaitingPush', 'operator-push-card'],
] as const;

describe('NeedsYouDialogHost', () => {
  it.each(CARDS)('%s shows its own card, and closes when the item leaves the list', (kind, card) => {
    const dialog = press({ decisions: FEED_DECISIONS[kind] });
    expect(within(dialog).getByTestId(card)).toBeInTheDocument();
    expect(within(dialog).queryByTestId('needs-you-dialog-fallback')).toBeNull();
    const withIssue = kind === 'budgetHold' || kind === 'awaitingPush';
    expect(within(dialog).queryAllByRole('button', { name: 'Open issue' })).toHaveLength(withIssue ? 1 : 0);
    list({});
    gone();
    expect(useNeedsYouDialogStore.getState().item).toBeNull();
  });

  it.each(['budgetHold', 'awaitingPush'] as const)('%s: Open issue closes the dialog before the drawer opens', (kind) => {
    let dialogWhenOpened: unknown = 'not opened';
    const openIssue = vi.fn(() => { dialogWhenOpened = useNeedsYouDialogStore.getState().item; });
    useDashboardStore.setState({ openIssue: openIssue as never });
    fireEvent.click(within(press({ decisions: FEED_DECISIONS[kind] })).getByRole('button', { name: 'Open issue' }));
    expect(openIssue).toHaveBeenCalledWith('PAN-12', undefined, undefined, undefined);
    expect(dialogWhenOpened).toBeNull();
    gone();
  });

  it('closes when a button of the card leads to another page', () => {
    fireEvent.click(within(press({ decisions: FEED_DECISIONS.diskLow })).getByRole('button', { name: 'Open Resources' }));
    expect(window.location.pathname).toBe('/resources');
    gone();
  });

  it('closes when Settings, which is open already, shows another section', () => {
    window.history.replaceState(null, '', '/settings');
    fireEvent.click(within(press({ decisions: FEED_DECISIONS.machineUnreachable })).getByRole('button', { name: 'Open Machines' }));
    gone();
    press({ decisions: FEED_DECISIONS.diskLow });
    act(() => requestSettingsSection('anywhere'));
    gone();
  });

  it('goes on with a chat place after its item left the list', () => {
    press({ decisions: FEED_DECISIONS.chatPlace });
    list({});
    expect(screen.getByRole('dialog', { name: 'People to allow in “#team”' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    gone();
  });

  it('names what an agent of a linked machine waits for and where to answer it', () => {
    const dialog = press({ decisions: fleetDecisions([{ environmentId: 'env-1', label: 'laptop', conversations: [], agents: [{ id: 'agent-pan-12', issueId: 'PAN-12', pendingInputKinds: ['rateLimit'] }] }]) });
    expect(dialog).toHaveTextContent('Pick a model.');
    expect(dialog).toHaveTextContent('Answer it on laptop: open Overdeck there.');
    expect(within(dialog).getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Close']);
    expect(window.location.pathname).toBe('/');
  });

  const prompt = (over: Partial<PendingInputSubject> = {}): PendingInputSubject =>
    ({ agentId: 'agent-x', source: 'agent', kinds: ['permissionRequest'], permissionRequestIds: [], permissionView: 'terminal', since: '', ...over });

  it("opens the terminal of an agent without an issue in its own window", async () => {
    const dialog = press({ subjects: [prompt()] });
    expect(dialog).toHaveTextContent('Read it and answer it in the terminal.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open the terminal' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('agent-x', 'agent-x'));
    gone();
  });

  it('answers a permission request of an agent without an issue in the dialog', () => {
    const dialog = press({ subjects: [prompt({ permissionView: undefined, permissionRequestIds: ['p-1'] })] });
    expect(within(dialog).getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
  });

  it('says that the connection of an agent broke, and opens its terminal only when there is one', async () => {
    const decisions = connectionBreakDecisions({
      entries: [{ session: 'agent-x', id: 'agent-x', kind: 'agent', label: 'agent-x', issueId: null, role: null, since: '2026-12-30T10:00:00.000Z', tries: 3, state: 'gave-up', reason: 'tries' }],
    } as ConnectionBreakSnapshot);
    const dialog = press({ decisions });
    expect(dialog).toHaveTextContent(decisions[0]!.pendingQuestionPrompt!);
    expect(dialog).toHaveTextContent('Send a message to go on.');
    expect(within(dialog).queryByRole('button', { name: 'Open the terminal' })).toBeNull();
    act(() => useDashboardStore.setState({ agentsById: { 'agent-x': { id: 'agent-x' } } as never }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open the terminal' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('agent-x', 'agent-x'));
  });
});
