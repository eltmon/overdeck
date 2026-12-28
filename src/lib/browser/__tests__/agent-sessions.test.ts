import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrowserTabSnapshot } from '@overdeck/contracts';

import type { BrowserCaller } from '../agent-caller.js';
import {
  AGENT_CURSOR_CLICK_LEAD_MS,
  AGENT_CURSOR_MOVE_MS,
  AGENT_TAB_IDLE_MS,
  AGENT_TAB_LIMIT,
  AgentSessions,
  type AgentSessionsHost,
  type SessionTab,
} from '../agent-sessions.js';
import { setRecordingForTests } from '../captures/tab-recording.js';
import { BrowserControlBusyError } from '../tab-control.js';

// PAN-6042 D-5/D-6/D-7: the current-tab rule, claims, limits, the idle sweep and the agent pointer.

const agent = (agentId: string): BrowserCaller => ({
  kind: 'agent',
  agentId,
  agentKind: 'agent',
  label: `${agentId} · work`,
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots: [],
});

const snapshot = (tabId: string, agentId: string | null = null): BrowserTabSnapshot => ({
  tabId,
  owner: { kind: 'issue', issueId: 'PAN-1' },
  profileId: 'agents',
  navStatus: { _tag: 'Success', url: `https://example.com/${tabId}`, title: tabId },
  lifecycle: { _tag: 'Live' },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: agentId === null ? null : { id: agentId, label: agentId },
  createdAt: 't',
  updatedAt: 't',
});

function fakeHost(initial: SessionTab[] = []) {
  let tabs = [...initial];
  const released: string[] = [];
  const unprotected: string[] = [];
  const host = {
    tabs: vi.fn(async () => tabs),
    claim: vi.fn(async (tabId: string) => () => void released.push(tabId)),
    protect: vi.fn(async (tabId: string) => () => void unprotected.push(tabId)),
    closeTab: vi.fn(async (tabId: string) => {
      tabs = tabs.filter((tab) => tab.snapshot.tabId !== tabId);
    }),
    atTabLimit: vi.fn(async () => false),
  } satisfies AgentSessionsHost;
  return {
    host,
    released,
    unprotected,
    setTabs: (next: SessionTab[]) => {
      tabs = next;
    },
  };
}

const tab = (tabId: string, viewers = 0): SessionTab => ({ snapshot: snapshot(tabId), viewers });

afterEach(() => {
  vi.useRealTimers();
});

describe('currentTab (D-6)', () => {
  it('prefers the last-used tab, then the one watched tab, then the only tab', () => {
    const sessions = new AgentSessions(fakeHost().host);
    const caller = agent('a');
    expect(sessions.currentTab(caller, [tab('t1'), tab('t2', 1)])).toBe('t2');
    expect(sessions.currentTab(caller, [tab('t1')])).toBe('t1');
    sessions.touch(caller, 't1');
    expect(sessions.currentTab(caller, [tab('t1'), tab('t2', 1)])).toBe('t1');
  });

  it('asks for a tabId when several tabs fit and none is watched, and reports no tab', () => {
    const sessions = new AgentSessions(fakeHost().host);
    let failure: unknown;
    try {
      sessions.currentTab(agent('a'), [tab('t1'), tab('t2')]);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'browser_tab_required',
      detail: { candidates: [{ tabId: 't1', title: 't1' }, { tabId: 't2', title: 't2' }] },
    });
    expect(() => sessions.currentTab(agent('a'), [])).toThrowError(expect.objectContaining({ code: 'browser_no_tab' }));
  });
});

describe('limits (D-7)', () => {
  it('refuses a ninth tab of one agent', async () => {
    const fake = fakeHost();
    const sessions = new AgentSessions(fake.host);
    const caller = agent('a');
    const opened = Array.from({ length: AGENT_TAB_LIMIT }, (_, i) => tab(`t${i}`));
    fake.setTabs(opened);
    for (const each of opened) sessions.recordOpened(caller, each.snapshot.tabId);
    await expect(sessions.prepareOpen(caller)).rejects.toMatchObject({ code: 'browser_tab_limit' });
  });

  it('closes the longest-idle unwatched agent tab when the global limit is full', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fake = fakeHost([tab('old'), tab('older'), tab('watched', 1)]);
    fake.host.atTabLimit.mockResolvedValue(true);
    const sessions = new AgentSessions(fake.host);
    sessions.recordOpened(agent('b'), 'older');
    sessions.recordOpened(agent('b'), 'watched');
    vi.setSystemTime(60_000);
    sessions.recordOpened(agent('c'), 'old');

    vi.setSystemTime(60_000 + AGENT_TAB_IDLE_MS);
    await sessions.prepareOpen(agent('a'));
    expect(fake.host.closeTab).toHaveBeenCalledTimes(1);
    expect(fake.host.closeTab).toHaveBeenCalledWith('older');
  });

  it('closes nothing when no agent tab has been idle for 30 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fake = fakeHost([tab('fresh')]);
    fake.host.atTabLimit.mockResolvedValue(true);
    const sessions = new AgentSessions(fake.host);
    sessions.recordOpened(agent('b'), 'fresh');
    vi.setSystemTime(AGENT_TAB_IDLE_MS - 1);
    await sessions.prepareOpen(agent('a'));
    expect(fake.host.closeTab).not.toHaveBeenCalled();
  });
});

describe('claims (D-5)', () => {
  it('claims once, protects the tab, and maps a viewer in control to browser_human_control', async () => {
    const fake = fakeHost([tab('t1')]);
    const sessions = new AgentSessions(fake.host);
    const caller = agent('a');
    await sessions.claim(caller, { tabId: 't1', agent: null });
    await sessions.claim(caller, { tabId: 't1', agent: { id: 'a', label: 'a' } });
    expect(fake.host.claim).toHaveBeenCalledTimes(1);
    expect(fake.host.claim).toHaveBeenCalledWith('t1', { agentId: 'a', label: 'a · work' });
    expect(fake.host.protect).toHaveBeenCalledWith('t1', 'agent');

    fake.host.claim.mockRejectedValueOnce(new BrowserControlBusyError({ tabId: 't2' }));
    await expect(sessions.claim(caller, { tabId: 't2', agent: null })).rejects.toMatchObject({ code: 'browser_human_control' });
    await expect(sessions.claim(caller, { tabId: 't3', agent: { id: 'other', label: 'PAN-2 · work' } })).rejects.toMatchObject({
      code: 'browser_agent_mismatch',
    });
  });

  it('releases an idle claim, drops its protection and ends the assignment on the sweep', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fake = fakeHost([tab('t1', 1)]);
    const sessions = new AgentSessions(fake.host);
    await sessions.claim(agent('a'), { tabId: 't1', agent: null });
    sessions.start();
    await vi.advanceTimersByTimeAsync(AGENT_TAB_IDLE_MS - 60_000);
    expect(fake.released).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.released).toEqual(['t1']);
    expect(fake.unprotected).toEqual(['t1']);
    expect(sessions.holds(agent('a'), 't1')).toBe(false);
    sessions.stop();
  });

  it('keeps a tab with a pending sign-in open for more than 30 minutes, also when the global limit is full (PAN-7797)', async () => {
    let now = 0;
    const fake = fakeHost([tab('t1'), tab('t2')]);
    fake.host.atTabLimit.mockResolvedValue(true);
    const held = new Set(['t1']);
    const sessions = new AgentSessions({ ...fake.host, held: (tabId) => held.has(tabId) }, () => now);
    sessions.recordOpened(agent('a'), 't1');
    now = AGENT_TAB_IDLE_MS * 2;
    sessions.recordOpened(agent('a'), 't2');
    await sessions.sweep();
    await sessions.prepareOpen(agent('b'));
    expect(fake.host.closeTab).not.toHaveBeenCalled();
    // The wait was no idle time: the agent has 30 minutes from its end to come back.
    held.clear();
    now += AGENT_TAB_IDLE_MS - 1;
    await sessions.sweep();
    expect(fake.host.closeTab).not.toHaveBeenCalledWith('t1');
    now += 1;
    await sessions.sweep();
    expect(fake.host.closeTab).toHaveBeenCalledWith('t1');
  });

  it('closes an idle unwatched agent tab on the sweep and keeps a watched one', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fake = fakeHost([tab('quiet'), tab('watched', 1)]);
    const sessions = new AgentSessions(fake.host);
    sessions.recordOpened(agent('a'), 'quiet');
    sessions.recordOpened(agent('a'), 'watched');
    vi.setSystemTime(AGENT_TAB_IDLE_MS);
    await sessions.sweep();
    expect(fake.host.closeTab).toHaveBeenCalledWith('quiet');
    expect(fake.host.closeTab).not.toHaveBeenCalledWith('watched');
    expect(sessions.opened(agent('a'), 'quiet')).toBe(false);
  });
});

describe('claimEnded (PAN-6043 D-17)', () => {
  it('fires once when the claim is released, and not for a tab with no claim', async () => {
    const fake = fakeHost([tab('t1'), tab('t2')]);
    const claimEnded = vi.fn();
    const sessions = new AgentSessions({ ...fake.host, claimEnded });
    await sessions.claim(agent('a'), { tabId: 't1', agent: null });
    sessions.release(agent('a'), 't1');
    sessions.release(agent('a'), 't1');
    sessions.release(agent('a'), 't2');
    expect(claimEnded).toHaveBeenCalledTimes(1);
    expect(claimEnded).toHaveBeenCalledWith('t1', 'a');
  });

  it('fires when the idle sweep releases a claim and when it closes a claimed tab', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fake = fakeHost([tab('watched', 1), tab('opened')]);
    const claimEnded = vi.fn();
    const sessions = new AgentSessions({ ...fake.host, claimEnded });
    await sessions.claim(agent('a'), { tabId: 'watched', agent: null });
    sessions.recordOpened(agent('a'), 'opened');
    await sessions.claim(agent('a'), { tabId: 'opened', agent: null });
    vi.setSystemTime(AGENT_TAB_IDLE_MS);
    await sessions.sweep();
    expect(fake.host.closeTab).toHaveBeenCalledWith('opened');
    expect(claimEnded.mock.calls.map(([tabId]) => tabId).sort()).toEqual(['opened', 'watched']);
  });
});

describe('recordAction', () => {
  it('keeps the newest 50 actions with their outcome', async () => {
    const sessions = new AgentSessions(fakeHost().host);
    const caller = agent('a');
    for (let i = 0; i < 52; i++) await sessions.recordAction(caller, `click ${i}`, async () => i);
    await expect(sessions.recordAction(caller, 'boom', async () => Promise.reject(new Error('nope\nmore')))).rejects.toThrow('nope');
    const timeline = sessions.timeline(caller);
    expect(timeline).toHaveLength(50);
    expect(timeline[0]!.action).toBe('click 3');
    expect(timeline.at(-1)).toMatchObject({ action: 'boom', status: 'failed', error: 'nope' });
  });
});

describe('pointerFor', () => {
  it('sends a move, then a click, to each viewer before it resolves', async () => {
    vi.useFakeTimers();
    const sessions = new AgentSessions(fakeHost().host);
    const outputs: unknown[] = [];
    const viewer = { push: (output: unknown) => void outputs.push(output) };
    let done = false;
    const reported = sessions.pointerFor({ viewerSet: new Set([viewer]) })({ x: 10, y: 20 }, 'click').then(() => {
      done = true;
    });
    expect(outputs).toEqual([{ type: 'pointer', phase: 'move', x: 10, y: 20, sequence: 1 }]);
    await vi.advanceTimersByTimeAsync(AGENT_CURSOR_MOVE_MS);
    expect(outputs.at(-1)).toEqual({ type: 'pointer', phase: 'click', x: 10, y: 20, sequence: 2 });
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(AGENT_CURSOR_CLICK_LEAD_MS);
    await reported;
    expect(done).toBe(true);
  });

  it('does nothing without viewers', async () => {
    const sessions = new AgentSessions(fakeHost().host);
    await expect(sessions.pointerFor({ viewerSet: new Set() })({ x: 1, y: 1 }, 'click')).resolves.toBeUndefined();
  });

  it('draws the pointer into a running recording, also without viewers (PAN-6043 D-14)', async () => {
    vi.useFakeTimers();
    const sessions = new AgentSessions(fakeHost().host);
    const tab = { viewerSet: new Set<{ push: (output: unknown) => void }>() };
    const evaluate = vi.fn(async () => undefined);
    setRecordingForTests(tab, { by: 'agent', owner: 'a', encoder: { evaluate } as never, startedAt: 't' });
    const reported = sessions.pointerFor(tab)({ x: 10, y: 20 }, 'click');
    await vi.advanceTimersByTimeAsync(AGENT_CURSOR_MOVE_MS + AGENT_CURSOR_CLICK_LEAD_MS);
    await reported;
    expect(evaluate.mock.calls.map(([, arg]) => arg)).toEqual([
      [10, 20, false],
      [10, 20, true],
    ]);
  });
});
