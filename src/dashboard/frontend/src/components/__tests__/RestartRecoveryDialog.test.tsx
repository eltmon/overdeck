/**
 * PAN-5803 WI-11: the restart-recovery dialog. Opens by itself for interrupted
 * work nobody answered for (PAN-7512), groups by project, posts the selection, and switches its footer
 * for a running and a finished Resume all. fetch is stubbed; GETs answer the
 * snapshot under test and POSTs are recorded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';

const { toastFn } = vi.hoisted(() => ({ toastFn: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastFn }));

import { RestartRecoveryDialogHost, groupRecoveryItems } from '../RestartRecoveryDialog';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from '../../lib/backendRestartRecovery';
import {
  SEEN_INCIDENT_STORAGE_KEY,
  deselectedFor,
  isIncidentSeen,
  markIncidentSeen,
  useRestartRecoveryDialogStore,
} from '../../lib/restartRecoveryDialogStore';

const LOST_AT = '2026-12-01T19:04:00.000Z';

function offer(overrides: Partial<BackendRestartRecoverySnapshot> = {}): BackendRestartRecoverySnapshot {
  return {
    lostAt: LOST_AT,
    cause: 'reboot',
    conversations: [
      { name: 'flywheel', title: 'Flywheel', session: 'conv-flywheel', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:03:00.000Z' },
      { name: 'cal', title: 'Calendar sync rollout', session: 'conv-4087', projectKey: 'myn', projectName: 'Mind Your Now', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:02:00.000Z' },
      { name: 'twitch', title: 'Twitch overlay', session: 'conv-4101', projectKey: 'dfai', projectName: 'DFAI', harness: 'pi', model: 'kimi-k3', lastActivityAt: '2026-12-01T19:01:00.000Z' },
      { name: 'restic', title: 'restic retention question', session: 'conv-4110', projectKey: null, projectName: null, harness: 'claude-code', model: 'haiku-5-5', lastActivityAt: '2026-12-01T18:59:00.000Z' },
    ],
    agents: [
      { id: 'agent-pan-5802', issueId: 'PAN-5802', label: 'PAN-5802 work agent', role: 'work', session: 'agent-pan-5802', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'sonnet-5-5', lastActivityAt: '2026-12-01T19:04:00.000Z' },
    ],
    run: null,
    notListed: [{ id: 'paused-one', kind: 'conversation', label: 'Paused one', reason: 'paused' }],
    pressure: { band: 'ok', availableBytes: 38.4 * 1024 ** 3 },
    ...overrides,
  };
}

let current: BackendRestartRecoverySnapshot;
let posts: Array<{ path: string; body: unknown }>;

beforeEach(() => {
  window.localStorage.removeItem(SEEN_INCIDENT_STORAGE_KEY);
  useRestartRecoveryDialogStore.getState().close();
  useRestartRecoveryDialogStore.getState().clearSelection();
  toastFn.mockClear();
  posts = [];
  current = offer();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'POST') {
      posts.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify(current), { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderHost(snapshot: BackendRestartRecoverySnapshot = current) {
  current = snapshot;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(BACKEND_RESTART_RECOVERY_QUERY_KEY, snapshot);
  render(<QueryClientProvider client={client}><RestartRecoveryDialogHost /></QueryClientProvider>);
  return client;
}

const dialog = () => screen.getByRole('dialog');
const groupNames = () => screen.getAllByTestId('restart-recovery-group').map((group) => group.querySelector('span[class*="groupName"]')?.textContent);

const ALL_INTERRUPTED = { conversations: ['flywheel', 'cal', 'twitch', 'restic'], agents: ['agent-pan-5802'] };
const IDLE = [{ name: 'idle-a', title: 'Idle A', session: 'conv-idle-a', projectKey: 'overdeck', projectName: 'Overdeck' }];
const PALETTE = 'Reopen it with Review restart recovery… in the command palette.';

/** Deliver a new snapshot to the mounted host, as a push would. */
async function push(client: QueryClient, snapshot: BackendRestartRecoverySnapshot) {
  current = snapshot;
  await act(async () => {
    client.setQueryData(BACKEND_RESTART_RECOVERY_QUERY_KEY, snapshot);
    // React Query notifies its observers in a later macrotask.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const openByPerson = () => act(() => useRestartRecoveryDialogStore.getState().openDialog());

describe('when it opens and closes by itself (PAN-7512)', () => {
  it('does not open for idle conversations alone, but openDialog does', async () => {
    renderHost(offer({ cause: 'shutdown', conversations: [], agents: [], idle: IDLE }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    openByPerson();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Idle A' })).toBeInTheDocument();
  });

  it('opens for interrupted and idle together', async () => {
    renderHost(offer({ cause: 'shutdown', idle: IDLE }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('closes when the interrupted work left the offer, and does not open for what remains', async () => {
    const client = renderHost(offer({ cause: 'shutdown', idle: IDLE }));
    await screen.findByRole('dialog');
    await push(client, offer({ cause: 'shutdown', conversations: [], agents: [], idle: IDLE }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(false);
  });

  it('does not open for an offer answered in another browser', async () => {
    renderHost(offer({ answered: true }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes when another browser answers, if it opened by itself', async () => {
    const client = renderHost();
    await screen.findByRole('dialog');
    await push(client, offer({ answered: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it.each([
    ['after a click on a checkbox', async () => userEvent.click(screen.getByRole('checkbox', { name: 'Flywheel' }))],
    ['after openDialog', async () => openByPerson()],
  ])('stays open %s', async (_name, touch) => {
    const client = renderHost();
    await screen.findByRole('dialog');
    await touch();
    await push(client, offer({ answered: true }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('keeps the dialog that shows its own run', async () => {
    const client = renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Resume all 5' }));
    await push(client, offer({ answered: true }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('where the texts say a session is found (PAN-7512)', () => {
  const hint = () => dialog().querySelector('p[class*="hint"]')?.textContent;
  const titles = () => [screen.getByRole('button', { name: 'Later' }).title, screen.getByRole('button', { name: 'Close, decide later' }).title];
  const PRESSURE = 'One at a time. Before each resume Overdeck waits until memory and CPU pressure allow it. ';

  it('names Needs you and the top bar for interrupted work', async () => {
    renderHost();
    await screen.findByRole('dialog');
    expect(hint()).toBe(`${PRESSURE}Unchecked items stay in Needs you.`);
    expect(titles()).toEqual(['Close the dialog. Reopen it from Resume… in the top bar.', 'Close. Reopen it from Resume… in the top bar.']);
    expect(screen.getByRole('button', { name: 'Resume none' })).toHaveAttribute('title', 'Drop the offer. Nothing resumes.');
  });

  it('names both places with idle ones beside interrupted work', async () => {
    renderHost(offer({ cause: 'shutdown', idle: IDLE }));
    await screen.findByRole('dialog');
    expect(hint()).toBe(`${PRESSURE}Unchecked items stay in Needs you, idle ones only in the conversation list.`);
  });

  it('names the conversation list and the command palette for idle ones alone, and posts no later', async () => {
    renderHost(offer({ cause: 'shutdown', conversations: [], agents: [], idle: IDLE }));
    openByPerson();
    await screen.findByRole('dialog');
    expect(hint()).toBe(`${PRESSURE}Unchecked conversations stay in the conversation list.`);
    expect(titles()).toEqual([`Close the dialog. ${PALETTE}`, `Close. ${PALETTE}`]);
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(toastFn).toHaveBeenCalledWith(`Closed. ${PALETTE}`);
    expect(posts).toEqual([]);
    expect(isIncidentSeen(`shutdown:${LOST_AT}`)).toBe(false);
  });

  it('says where the rest of a finished run stays', async () => {
    const base = offer();
    // The failed item is still offered, so the dialog opens on the run's results.
    renderHost(offer({
      cause: 'shutdown',
      conversations: base.conversations,
      agents: [],
      idle: IDLE,
      answered: true,
      run: { state: 'done', startedAt: LOST_AT, finishedAt: LOST_AT, current: null, waitingForPressure: false, results: [{ name: 'flywheel', outcome: 'failed' }], conversations: base.conversations.slice(0, 1), agents: [] },
    }));
    openByPerson();
    await screen.findByRole('dialog');
    expect(screen.getByTestId('restart-recovery-runline')).toHaveTextContent('3 not selected stay in Needs you. 1 idle stay in the conversation list.');
  });
});

describe('opening for a new incident', () => {
  it('opens for an unseen incident', async () => {
    renderHost();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Resume what was running before the restart?' })).toBeInTheDocument();
    expect(screen.getByText('Unclean restart')).toBeInTheDocument();
  });

  it('stays closed for a seen incident until openDialog runs', async () => {
    markIncidentSeen(`reboot:${LOST_AT}`);
    renderHost();
    await act(async () => {});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => useRestartRecoveryDialogStore.getState().openDialog());
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('an unexpected body', () => {
  it('renders nothing and does not throw for {} or an older snapshot without agents', async () => {
    renderHost({} as unknown as BackendRestartRecoverySnapshot);
    await act(async () => {});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const older = { ...offer(), agents: undefined } as unknown as BackendRestartRecoverySnapshot;
    renderHost(older);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('grouping and selection', () => {
  it('groups by project name with No project last, conversations before agents', async () => {
    renderHost();
    await screen.findByRole('dialog');
    expect(groupNames()).toEqual(['DFAI', 'Mind Your Now', 'Overdeck', 'No project']);
    const overdeckItems = within(screen.getAllByTestId('restart-recovery-group')[2]!).getAllByTestId('restart-recovery-item');
    expect(overdeckItems.map((item) => item.getAttribute('data-item'))).toEqual(['conversation:flywheel', 'agent:agent-pan-5802']);
    expect(screen.getByText('1 not listed because the skip rules drop them')).toBeInTheDocument();
    expect(screen.getByText(/38\.4 GB available · pressure low · admitting/)).toBeInTheDocument();
  });

  it('makes the group checkbox indeterminate when one item is unchecked', async () => {
    renderHost();
    await screen.findByRole('dialog');
    expect(screen.getByRole('button', { name: /Resume 5 selected/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Flywheel' }));
    const groupBox = screen.getByRole('checkbox', { name: 'Select all in Overdeck' }) as HTMLInputElement;
    expect(groupBox.indeterminate).toBe(true);
    expect(screen.getByRole('button', { name: /Resume 4 selected/ })).toBeInTheDocument();
  });

  it('groupRecoveryItems puts newer activity first within a kind', () => {
    const base = { kind: 'conversation' as const, issueId: null, sub: '', projectKey: 'p', projectName: 'P' };
    const groups = groupRecoveryItems([
      { ...base, key: 'conversation:old', id: 'old', title: 'old', lastActivityAt: '2026-12-01T10:00:00Z' },
      { ...base, key: 'conversation:new', id: 'new', title: 'new', lastActivityAt: '2026-12-01T11:00:00Z' },
    ]);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(['new', 'old']);
  });
});

describe('Later (PAN-7512)', () => {
  it('posts later for the interrupted work and leaves no mark once the server answered', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(JSON.stringify(current), { status: 200 });
      posts.push({ path: String(input), body: JSON.parse(String(init.body)) });
      current = offer({ cause: 'shutdown', idle: IDLE, answered: true });
      return new Response(JSON.stringify({ answered: true }), { status: 200 });
    }));
    const client = renderHost(offer({ cause: 'shutdown', idle: IDLE }));
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(toastFn).toHaveBeenCalledWith('Closed. Reopen it from Resume… in the top bar.');
    await waitFor(() => expect(client.getQueryData<BackendRestartRecoverySnapshot>(BACKEND_RESTART_RECOVERY_QUERY_KEY)?.answered).toBe(true));
    await waitFor(() => expect(window.localStorage.getItem(SEEN_INCIDENT_STORAGE_KEY)).toBeNull());
    expect(posts).toEqual([{ path: '/api/backend-restart-recovery/later', body: ALL_INTERRUPTED }]);
  });

  it('keeps the mark when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(JSON.stringify(current), { status: 200 });
      posts.push({ path: String(input), body: undefined });
      return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
    }));
    renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    await act(async () => {});
    expect(isIncidentSeen(`reboot:${LOST_AT}`)).toBe(true);
  });
});

describe('offer actions', () => {
  it('posts the selected ids from the primary button', async () => {
    renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Twitch overlay' }));
    await userEvent.click(screen.getByRole('button', { name: /Resume 4 selected/ }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      path: '/api/backend-restart-recovery/resume-all',
      body: { conversations: ['flywheel', 'cal', 'restic'], agents: ['agent-pan-5802'] },
    });
    // The server keeps the answer of a started run.
    expect(isIncidentSeen(`reboot:${LOST_AT}`)).toBe(false);
  });

  it('Enter resumes the selection', async () => {
    renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Flywheel' }));
    fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Flywheel' }), { key: 'Enter' });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ conversations: ['cal', 'twitch', 'restic'], agents: ['agent-pan-5802'] });
  });

  it('Later closes and marks the incident seen', async () => {
    renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The stubbed server never says `answered`, so the mark stays.
    expect(isIncidentSeen(`reboot:${LOST_AT}`)).toBe(true);
    expect(toastFn).toHaveBeenCalledWith('Closed. Reopen it from Resume… in the top bar.');
  });

  it('Escape behaves as Later', async () => {
    renderHost();
    await screen.findByRole('dialog');
    fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Flywheel' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(posts).toEqual([{ path: '/api/backend-restart-recovery/later', body: ALL_INTERRUPTED }]));
  });

  it('Resume none posts dismiss', async () => {
    renderHost();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Resume none' }));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/backend-restart-recovery/dismiss', body: undefined }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(toastFn).toHaveBeenCalledWith('Offer dropped. Nothing was resumed.');
  });
});

describe('idle conversations a shutdown stopped (PAN-6884)', () => {
  const shutdownOffer = (overrides: Partial<BackendRestartRecoverySnapshot> = {}) => offer({
    cause: 'shutdown',
    idle: [
      { name: 'idle-a', title: 'Idle A', session: 'conv-idle-a', projectKey: 'overdeck', projectName: 'Overdeck' },
      { name: 'idle-b', title: 'Idle B', session: 'conv-idle-b', projectKey: 'myn', projectName: 'Mind Your Now' },
    ],
    stopped: { total: 51, interrupted: 5, idle: 2, settled: 44 },
    ...overrides,
  });

  it('says what the shutdown stopped and lists the idle ones last, unchecked', async () => {
    renderHost(shutdownOffer());
    await screen.findByRole('dialog');
    expect(dialog()).toHaveTextContent('stopped 51 sessions: 5 with work to continue (agents, mid-turn conversations, the Flywheel), 2 open and idle and 44 settled.');
    expect(groupNames()).toEqual(['DFAI', 'Mind Your Now', 'Overdeck', 'No project', 'Idle conversations']);
    expect(screen.getByRole('checkbox', { name: 'Idle A' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Flywheel' })).toBeChecked();
    expect(screen.getByRole('button', { name: /Resume 5 selected/ })).toBeInTheDocument();
  });

  it('Enter and the selection bar leave the idle ones out', async () => {
    renderHost(shutdownOffer());
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select every interrupted item' }));
    fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Flywheel' }), { key: 'Enter' });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ conversations: ['flywheel', 'cal', 'twitch', 'restic'], agents: ['agent-pan-5802'] });
  });

  it('Resume all interrupted posts no body', async () => {
    renderHost(shutdownOffer());
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Resume all interrupted 5' }));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/backend-restart-recovery/resume-all', body: undefined }]));
  });

  it('posts checked idle conversations under idle, and keeps them across a reopen', async () => {
    renderHost(shutdownOffer({ conversations: [], agents: [] }));
    openByPerson();
    await screen.findByRole('dialog');
    expect(screen.getByRole('button', { name: /Resume 0 selected/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all in Idle conversations' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Idle B' }));
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    act(() => useRestartRecoveryDialogStore.getState().openDialog());
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: /Resume 1 selected/ }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ conversations: [], agents: [], idle: ['idle-a'] });
  });
});

describe('keeping the selection (PAN-6011)', () => {
  it('keeps an unchecked item across X then reopening for the same incident', async () => {
    renderHost(offer());
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Calendar sync rollout' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close, decide later' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => useRestartRecoveryDialogStore.getState().openDialog());
    await screen.findByRole('dialog');
    expect(screen.getByRole('checkbox', { name: 'Calendar sync rollout' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: /Resume 4 selected/ })).toBeInTheDocument();
  });

  it('empties the kept selection after a successful Resume N selected', async () => {
    renderHost(offer());
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Calendar sync rollout' }));
    await userEvent.click(screen.getByRole('button', { name: /Resume 4 selected/ }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(deselectedFor(useRestartRecoveryDialogStore.getState(), `reboot:${LOST_AT}`).size).toBe(0);
  });
});

describe('a run in progress and a finished run', () => {
  it('a running snapshot offers Stop after current, which posts stop', async () => {
    const base = offer();
    renderHost(offer({
      conversations: base.conversations.slice(1),
      run: {
        state: 'running',
        startedAt: LOST_AT,
        finishedAt: null,
        current: 'cal',
        waitingForPressure: false,
        results: [{ name: 'flywheel', outcome: 'resumed' }],
        conversations: base.conversations.slice(0, 2),
        agents: [],
      },
    }));
    await screen.findByRole('dialog');
    expect(screen.getByTestId('restart-recovery-runline')).toHaveTextContent('Resuming cal · 2 of 2, one at a time');
    expect(screen.getByText('Resuming')).toBeInTheDocument();
    expect(screen.getByText('Resumed')).toBeInTheDocument();
    expect(screen.getAllByText('not selected')).toHaveLength(3);
    // The group boxes show what the run was started with, not the cleared selection.
    expect(screen.getByRole('checkbox', { name: 'Select all in Mind Your Now' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select all in DFAI' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Stop after current' }));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/backend-restart-recovery/stop', body: undefined }]));
    expect(screen.getByRole('button', { name: 'Hide, keep running' })).toBeInTheDocument();
  });

  it('a done snapshot with a failed item still offered offers Retry failed', async () => {
    const base = offer();
    renderHost(offer({
      conversations: base.conversations.slice(1, 2),
      agents: [],
      run: {
        state: 'done',
        startedAt: LOST_AT,
        finishedAt: LOST_AT,
        current: null,
        waitingForPressure: false,
        results: [{ name: 'flywheel', outcome: 'resumed' }, { name: 'cal', outcome: 'failed', reason: 'workspace missing' }],
        conversations: base.conversations.slice(0, 2),
        agents: [],
      },
    }));
    await screen.findByRole('dialog');
    expect(screen.getByTestId('restart-recovery-runline')).toHaveTextContent('Finished: 1 resumed, 0 skipped, 1 failed.');
    expect(screen.getByText('workspace missing')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/backend-restart-recovery/resume-all', body: { conversations: ['cal'], agents: [] } }]));
  });
});
