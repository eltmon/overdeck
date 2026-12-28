// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): live agent browser state (PRD §5.3, D-5, D-6,
// D-7). Never persisted (epic D7): which tabs each agent opened, its last-used tab, its claims
// and their Memory Saver protections, its snapshot-delta baselines and its action timeline.
// Ported: `AGENT_TAB_LIMIT`, `AGENT_TAB_IDLE_MS`, `idleAgentTabs` / `freeIdleAgentSlot`,
// `pointerFor` (`AGENT_CURSOR_MOVE_MS`, `AGENT_CURSOR_CLICK_LEAD_MS`) and `recordAction`
// (`ACTION_TIMELINE_LIMIT`). Adaptations: state is keyed by agent id instead of t3code's agent
// session; the current-tab rule is Overdeck's D-6; a 60 s sweep closes idle agent tabs and
// releases idle claims; PAN-6043 (P7) adds the recording pointer; the desktop channel is not
// ported (P14).
import { randomUUID } from 'node:crypto';

import type { BrowserAutomationActionEvent, BrowserTabSnapshot } from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { recordingOf, recordingPointer } from './agent-recording-state.js';
import { BrowserAgentError, type PointerReporter } from './agent-refs.js';
import type { ViewerHandle } from './host-types.js';
import { BrowserControlBusyError, type BrowserAgentClaim } from './tab-control.js';

export const AGENT_TAB_LIMIT = 8;
export const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
export const AGENT_SWEEP_INTERVAL_MS = 60_000;
export const AGENT_CURSOR_MOVE_MS = 160;
export const AGENT_CURSOR_CLICK_LEAD_MS = 40;
export const ACTION_TIMELINE_LIMIT = 50;

export const HUMAN_CONTROL_MESSAGE =
  'A person controls this tab. If the page needs a sign-in, call request_sign_in. Else ask them to click Release control in the browser pane, or open your own tab with browser_open.';
export const NO_TAB_MESSAGE = 'No browser tab is open for you. Call browser_open.';

/** One tab as the session rules see it. */
export interface SessionTab {
  readonly snapshot: BrowserTabSnapshot;
  /** Dashboard viewers attached now. */
  readonly viewers: number;
}

/** What agent sessions need from the browser host (the routes build it from `ServerBrowser`). */
export interface AgentSessionsHost {
  readonly tabs: () => Promise<readonly SessionTab[]>;
  /** `ServerBrowser.claimForAgent`; throws `BrowserControlBusyError` while a viewer controls the tab. */
  readonly claim: (tabId: string, claim: BrowserAgentClaim) => Promise<() => void>;
  readonly protect: (tabId: string, reason: string) => Promise<() => void>;
  readonly closeTab: (tabId: string) => Promise<void>;
  /** Whether one more tab would pass `browser.max_tabs`. */
  readonly atTabLimit: () => Promise<boolean>;
  /** PAN-6043 D-17: an agent's claim on a tab ended (release, close, idle sweep). */
  readonly claimEnded?: (tabId: string, agentId: string) => void;
  /** PAN-7797: a pending sign-in needs the tab, so it is not closed for being idle. */
  readonly held?: (tabId: string) => boolean;
}

interface Claim {
  readonly release: () => void;
  readonly unprotect: () => void;
}

interface AgentRecord {
  readonly tabsOpened: Set<string>;
  lastTabId: string | null;
  /** When the agent last used each tab it opened or claimed. */
  readonly usedAt: Map<string, number>;
  readonly claims: Map<string, Claim>;
  readonly deltaBaselines: Map<string, readonly string[]>;
  readonly timeline: BrowserAutomationActionEvent[];
}

type MutableEvent = { -readonly [K in keyof BrowserAutomationActionEvent]: BrowserAutomationActionEvent[K] };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AgentSessions {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly reclaiming = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private pointerSequence = 0;

  constructor(
    private readonly host: AgentSessionsHost,
    private readonly now: () => number = Date.now,
  ) {}

  private record(agentId: string): AgentRecord {
    let record = this.agents.get(agentId);
    if (!record) {
      record = { tabsOpened: new Set(), lastTabId: null, usedAt: new Map(), claims: new Map(), deltaBaselines: new Map(), timeline: [] };
      this.agents.set(agentId, record);
    }
    return record;
  }

  /** Marks a tab used by the agent; an explicit tab becomes its last-used tab (D-6). */
  touch(caller: BrowserCaller, tabId: string): void {
    if (caller.kind !== 'agent') return;
    const record = this.record(caller.agentId);
    record.lastTabId = tabId;
    record.usedAt.set(tabId, this.now());
  }

  /**
   * D-6: the tab an agent's call targets when it names none. `candidates` are the in-scope tabs
   * the agent may use (unattended foreign-profile tabs already removed).
   */
  currentTab(caller: BrowserCaller, candidates: readonly SessionTab[]): string {
    if (caller.kind !== 'agent') {
      throw new BrowserAgentError('browser_tab_required', 'Pass tabId: the operator has no current tab.', { candidates: summary(candidates) });
    }
    const last = this.agents.get(caller.agentId)?.lastTabId;
    if (last && candidates.some((tab) => tab.snapshot.tabId === last)) return last;
    const watched = candidates.filter((tab) => tab.viewers > 0);
    if (watched.length === 1) return watched[0]!.snapshot.tabId;
    if (candidates.length === 1) return candidates[0]!.snapshot.tabId;
    if (candidates.length === 0) throw new BrowserAgentError('browser_no_tab', NO_TAB_MESSAGE);
    throw new BrowserAgentError('browser_tab_required', 'More than one browser tab is open for you. Pass tabId; browser_tabs lists them.', {
      candidates: summary(candidates),
    });
  }

  /** Whether the agent opened this tab. */
  opened(caller: BrowserCaller, tabId: string): boolean {
    return caller.kind === 'agent' && (this.agents.get(caller.agentId)?.tabsOpened.has(tabId) ?? false);
  }

  /** Whether the agent holds a claim on the tab. */
  holds(caller: BrowserCaller, tabId: string): boolean {
    return caller.kind === 'agent' && (this.agents.get(caller.agentId)?.claims.has(tabId) ?? false);
  }

  /**
   * D-7: room for one more agent tab. Refuses an agent at its own limit; when only the global
   * limit is full, first closes the longest-idle agent tab of any agent idle ≥ 30 minutes and
   * watched by nobody.
   */
  async prepareOpen(caller: BrowserCaller): Promise<void> {
    if (caller.kind !== 'agent') return;
    const tabs = await this.host.tabs();
    const live = new Set(tabs.map((tab) => tab.snapshot.tabId));
    const record = this.record(caller.agentId);
    for (const tabId of record.tabsOpened) if (!live.has(tabId)) this.forgetTab(tabId);
    if (record.tabsOpened.size >= AGENT_TAB_LIMIT) {
      throw new BrowserAgentError(
        'browser_tab_limit',
        `You have ${AGENT_TAB_LIMIT} browser tabs open. Close one with browser_close, or reuse one from browser_tabs.`,
      );
    }
    if (!(await this.host.atTabLimit())) return;
    const viewers = new Map(tabs.map((tab) => [tab.snapshot.tabId, tab.viewers]));
    const cutoff = this.now() - AGENT_TAB_IDLE_MS;
    const idle = this.idleAgentTabs(viewers, cutoff).sort((a, b) => a.usedAt - b.usedAt)[0];
    if (!idle) return;
    this.reclaiming.add(idle.tabId);
    try {
      await this.host.closeTab(idle.tabId);
      this.forgetTab(idle.tabId);
    } finally {
      this.reclaiming.delete(idle.tabId);
    }
  }

  private idleAgentTabs(viewers: ReadonlyMap<string, number>, cutoff: number) {
    const idle: Array<{ tabId: string; usedAt: number }> = [];
    for (const record of this.agents.values()) {
      for (const tabId of record.tabsOpened) {
        const usedAt = record.usedAt.get(tabId) ?? 0;
        if (usedAt <= cutoff && (viewers.get(tabId) ?? 0) === 0 && viewers.has(tabId) && !this.reclaiming.has(tabId) && !this.host.held?.(tabId)) {
          idle.push({ tabId, usedAt });
        }
      }
    }
    return idle;
  }

  /** Records a tab the agent opened with `browser_open`. */
  recordOpened(caller: BrowserCaller, tabId: string): void {
    if (caller.kind !== 'agent') return;
    this.record(caller.agentId).tabsOpened.add(tabId);
    this.touch(caller, tabId);
  }

  /**
   * D-5: makes the agent the tab's assigned agent before its first mutation. Refused while a
   * viewer controls the tab (`browser_human_control`) or another agent holds it
   * (`browser_agent_mismatch`). The claim also keeps Memory Saver off the tab.
   */
  async claim(caller: BrowserCaller, tab: Pick<BrowserTabSnapshot, 'tabId' | 'agent'>): Promise<void> {
    if (caller.kind !== 'agent') return;
    const record = this.record(caller.agentId);
    if (record.claims.has(tab.tabId) && tab.agent?.id === caller.agentId) {
      this.touch(caller, tab.tabId);
      return;
    }
    if (tab.agent && tab.agent.id !== caller.agentId) {
      throw new BrowserAgentError('browser_agent_mismatch', `${tab.agent.label} is driving this tab. Open your own tab with browser_open.`);
    }
    let release: () => void;
    try {
      release = await this.host.claim(tab.tabId, { agentId: caller.agentId, label: caller.label });
    } catch (cause) {
      if (cause instanceof BrowserControlBusyError) throw new BrowserAgentError('browser_human_control', HUMAN_CONTROL_MESSAGE);
      throw cause;
    }
    let unprotect: () => void = () => undefined;
    try {
      unprotect = await this.host.protect(tab.tabId, 'agent');
    } catch {
      // A tab that closed meanwhile needs no protection; the claim dies with it.
    }
    record.claims.get(tab.tabId)?.unprotect();
    record.claims.set(tab.tabId, { release, unprotect });
    this.touch(caller, tab.tabId);
  }

  /** Gives the tab back: the assignment ends and Memory Saver may free it again. */
  release(caller: BrowserCaller, tabId: string): boolean {
    if (caller.kind !== 'agent') return false;
    return this.releaseClaim(caller.agentId, tabId);
  }

  private releaseClaim(agentId: string, tabId: string): boolean {
    const record = this.agents.get(agentId);
    const claim = record?.claims.get(tabId);
    if (!record || !claim) return false;
    record.claims.delete(tabId);
    claim.unprotect();
    claim.release();
    this.host.claimEnded?.(tabId, agentId);
    return true;
  }

  /** A tab closed: drop it from every agent (subscribe to the host's `closed` tab events). */
  forgetTab(tabId: string): void {
    for (const record of this.agents.values()) {
      const claim = record.claims.get(tabId);
      if (claim) {
        record.claims.delete(tabId);
        claim.unprotect();
      }
      record.tabsOpened.delete(tabId);
      record.usedAt.delete(tabId);
      record.deltaBaselines.delete(tabId);
      if (record.lastTabId === tabId) record.lastTabId = null;
    }
  }

  /** The agent's `delta` baseline for a tab (agent-snapshot.ts reads and replaces it). */
  deltaBaseline(caller: BrowserCaller, tabId: string) {
    const key = caller.kind === 'agent' ? caller.agentId : 'operator';
    const record = this.record(key);
    return {
      get: () => record.deltaBaselines.get(tabId),
      set: (lines: readonly string[]) => void record.deltaBaselines.set(tabId, lines),
    };
  }

  /** The caller's action timeline, newest last (≤ 50). */
  timeline(caller: BrowserCaller): readonly BrowserAutomationActionEvent[] {
    return [...(this.agents.get(caller.kind === 'agent' ? caller.agentId : 'operator')?.timeline ?? [])];
  }

  /** Runs an action and records it in the caller's timeline (t3code `recordAction`). */
  recordAction<A>(caller: BrowserCaller, action: string, run: () => Promise<A>): Promise<A> {
    const record = this.record(caller.kind === 'agent' ? caller.agentId : 'operator');
    const event: MutableEvent = { id: randomUUID(), action, status: 'running', startedAt: new Date(this.now()).toISOString() };
    record.timeline.push(event);
    if (record.timeline.length > ACTION_TIMELINE_LIMIT) record.timeline.splice(0, record.timeline.length - ACTION_TIMELINE_LIMIT);
    return run().then(
      (result) => {
        event.status = 'succeeded';
        event.completedAt = new Date(this.now()).toISOString();
        return result;
      },
      (cause: unknown) => {
        event.status = cause instanceof BrowserAgentError && cause.code === 'browser_interrupted' ? 'interrupted' : 'failed';
        event.completedAt = new Date(this.now()).toISOString();
        event.error = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
        throw cause;
      },
    );
  }

  /**
   * Shows the agent's pointer to every viewer before input lands (t3code `pointerFor`): a move,
   * then 160 ms; for a click also a click mark, then 40 ms. PAN-6043 (D-14): a recording of the
   * tab draws the same pointer, also when nobody watches. Skipped when nobody watches and nothing
   * records.
   */
  pointerFor(tab: { readonly viewerSet: ReadonlySet<Pick<ViewerHandle, 'push'>> }): PointerReporter {
    return async ({ x, y }, phase) => {
      if (tab.viewerSet.size === 0 && recordingOf(tab) === null) return;
      const show = (next: 'move' | 'click') => {
        const sequence = ++this.pointerSequence;
        for (const viewer of tab.viewerSet) viewer.push({ type: 'pointer', phase: next, x, y, sequence });
        recordingPointer(tab, next, x, y);
      };
      show('move');
      await sleep(AGENT_CURSOR_MOVE_MS);
      if (phase !== 'click') return;
      show('click');
      await sleep(AGENT_CURSOR_CLICK_LEAD_MS);
    };
  }

  /**
   * D-7 sweep: closes agent tabs idle ≥ 30 minutes that nobody watches, and releases claims idle
   * ≥ 30 minutes on tabs the agent did not open (also the claims of a stopped agent, D-26).
   */
  async sweep(): Promise<void> {
    const tabs = await this.host.tabs();
    const viewers = new Map(tabs.map((tab) => [tab.snapshot.tabId, tab.viewers]));
    const cutoff = this.now() - AGENT_TAB_IDLE_MS;
    for (const [agentId, record] of this.agents) {
      for (const tabId of [...record.tabsOpened]) {
        // The wait for a person is not idle time: after it the agent has the full 30 minutes to come back.
        if (this.host.held?.(tabId)) record.usedAt.set(tabId, this.now());
        if (!viewers.has(tabId)) {
          this.forgetTab(tabId);
          continue;
        }
        if ((record.usedAt.get(tabId) ?? 0) <= cutoff && viewers.get(tabId) === 0 && !this.reclaiming.has(tabId)) {
          this.releaseClaim(agentId, tabId);
          await this.host.closeTab(tabId).catch(() => undefined);
          this.forgetTab(tabId);
        }
      }
      for (const tabId of [...record.claims.keys()]) {
        if (!record.tabsOpened.has(tabId) && (record.usedAt.get(tabId) ?? 0) <= cutoff) this.releaseClaim(agentId, tabId);
      }
    }
  }

  /** Starts the 60 s sweep; it never keeps the process alive. */
  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep().catch(() => undefined), AGENT_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }
}

const summary = (tabs: readonly SessionTab[]) =>
  tabs.map((tab) => ({
    tabId: tab.snapshot.tabId,
    title: tab.snapshot.navStatus._tag === 'Idle' ? '' : tab.snapshot.navStatus.title,
  }));
