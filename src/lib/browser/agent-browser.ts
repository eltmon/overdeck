/**
 * Agent browser tab operations (PAN-6042 WI-12): status, tabs, open, close, release, navigate,
 * dialog, resize and appearance, plus the helpers the page operations share (`resolveTarget`,
 * `runMutation`, `runRead`, `effectsHost`).
 *
 * Rules applied here: scope (D-4: an out-of-scope tab is `tab_not_found`), the current tab
 * (D-6), control (D-5: reads on the observe lane, mutations claim the tab and run on the agent
 * lane; the operator runs on the system lane without claiming), the foreign-profile rule (D-9),
 * named-URL checks (D-8), reveal (D-16), resize with viewport follow (D-18) and the 50 s cap
 * on every wait (D-19). Resize and appearance go through P3's `adjust` (PAN-6039), so the setting
 * is stored, survives navigation and reaches every viewer. While a person signs in on a tab for an
 * agent (PAN-7797), every operation on it and on the tabs opened from it is refused, except status,
 * close and release; status and tabs then name only the origin of its address. `notes` (PAN-6041, D-9) reads the
 * unsent Design Mode notes of in-scope tabs.
 */
import {
  BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS,
  BROWSER_AUTOMATION_MAX_TIMEOUT_MS,
  formatBrowserNotesAsMarkdown,
  formatBrowserPasskeyRequest,
  resolveBrowserViewport,
  type BrowserAutomationDialogInput,
  type BrowserAutomationEffects,
  type BrowserAutomationNavigateInput,
  type BrowserAutomationNotes,
  type BrowserAutomationOpenInput,
  type BrowserAutomationResizeInput,
  type BrowserAutomationResizeResult,
  type BrowserAutomationSetColorSchemeInput,
  type BrowserAutomationSetColorSchemeResult,
  type BrowserAutomationStatus,
  type BrowserAutomationTabSummary,
  type BrowserTabEvent,
  type BrowserTabOwner,
  type BrowserAutomationEnvironmentPortTarget,
  type BrowserExecutionHost,
  type BrowserTabSnapshot,
  type BrowserViewportSetting,
  type BrowserAppearance,
  type BrowserAgentEnvironment,
  type BrowserNote,
} from '@overdeck/contracts';

import { callerReaches, type BrowserCaller } from './agent-caller.js';
import { runWithActionEffects, type ActionEffectsHost, type StepCheck } from './agent-effects.js';
import { isForeignProfileTab, type ResolveOwnerProfile } from './agent-profile.js';
import { listNotes as listStoredNotes } from './design/note-store.js';
import { ownedVendorRefusal } from '../fleet/owner-assign.js';
import { canonicalVendor } from '../fleet/owner-vendors.js';
import { BrowserAgentError } from './agent-refs.js';
import { HUMAN_CONTROL_MESSAGE, type AgentSessions, type SessionTab } from './agent-sessions.js';
import type { ServerTab } from './host-types.js';
import { checkAgentUrl, type NavigationPolicyInput } from './navigation-policy.js';
import { resolveDialog } from './page-dialogs.js';
import { BrowserControlInterrupted } from './session-control.js';
import { runOnSystemLane } from './tab-control.js';
import { cancelPasskeyRequest, passkeyRequestOf } from './tab-passkeys.js';
import { listTabDownloads } from './tab-downloads.js';
import { blockedPrints } from './tab-print.js';

/** What the operations need from the browser host (the routes adapt `ServerBrowser`). */
export interface AgentBrowserHost {
  /** Every tab, hidden ones included. */
  readonly listTabs: () => Promise<readonly BrowserTabSnapshot[]>;
  readonly viewerCounts: () => Promise<ReadonlyMap<string, number>>;
  readonly openTab: (input: {
    readonly owner: BrowserTabOwner;
    readonly url?: string;
    readonly hidden?: boolean;
    readonly profileId?: string;
    readonly executionHost?: BrowserExecutionHost;
    /** PAN-6050 D-2: `server` streams the tab even in the desktop app; `opener` is who asked. */
    readonly render?: 'server';
    readonly opener?: 'agent' | 'person';
  }) => Promise<BrowserTabSnapshot>;
  readonly closeTab: (tabId: string) => Promise<void>;
  readonly withLiveTab: <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) => Promise<A>;
  /** P3's `adjust` chrome input: stores the setting and tells every viewer (D-18). */
  readonly adjust: (tabId: string, adjustment: { readonly viewport?: BrowserViewportSetting; readonly appearance?: BrowserAppearance }) => Promise<void>;
  readonly observeTabEvents: (listener: (event: BrowserTabEvent) => void) => () => void;
}

export interface RevealRequest {
  readonly tabId: string;
  readonly owner: BrowserTabOwner;
  readonly label: string;
}

export interface AgentBrowserDeps {
  readonly host: AgentBrowserHost;
  readonly sessions: AgentSessions;
  readonly policy: () => Promise<NavigationPolicyInput>;
  readonly lookup?: (host: string) => Promise<readonly string[]>;
  /** Publishes the `reveal-browser-tab` UI command (D-16). */
  readonly publishReveal: (request: RevealRequest) => void;
  /** The profile agents of an owner use (`agentProfileFor`, D-9); injected so tests need no profile store. */
  readonly agentProfile: ResolveOwnerProfile;
  /**
   * PAN-6043 (D-18): what agents changed or started on a tab (`agent-environment.ts`
   * `environmentOf`). Injected by the routes, since importing the observe modules here would make
   * an import cycle; status omits `environment` without it.
   */
  readonly environmentOf?: (tab: ServerTab) => BrowserAgentEnvironment;
  /** A tab's unsent Design Mode notes; defaults to the note store (PAN-6041). */
  readonly listNotes?: (tabId: string) => Promise<BrowserNote[]>;
  /** PAN-6047 D-10: the machine an owner's new tabs run on; default this machine. */
  readonly defaultExecutionHost?: (owner: BrowserTabOwner, profileId: string) => BrowserExecutionHost;
  /** PAN-7797: which of these tabs a pending sign-in keeps agents off (`SignInWatch.blocked`). */
  readonly signInTabs?: (tabs: readonly BrowserTabSnapshot[]) => ReadonlySet<string>;
}

/** PAN-6047 WI-22: an `environment-port` target as the URL it opens on the owner's machine. */
export function environmentPortUrl(target: BrowserAutomationEnvironmentPortTarget): string {
  return `${target.protocol ?? 'http'}://localhost:${target.port}${target.path ?? '/'}`;
}

const sameHost = (a: BrowserExecutionHost | undefined, b: BrowserExecutionHost): boolean => {
  const left = a ?? { kind: 'local' as const };
  return left.kind === 'local' ? b.kind === 'local' : b.kind === 'linked' && b.environmentId === left.environmentId;
};

/** A resolved target tab. */
export interface TargetTab extends SessionTab {
  readonly foreignProfile: boolean;
  /** PAN-6048 D-11: resolved for an agent caller, so extension pages are refused. */
  readonly forAgent?: boolean;
  /** PAN-7797: a person signs in here; `snapshot` then holds only the origin of the address, and no title. */
  readonly signIn: boolean;
}

const EXTENSION_PAGE = /^chrome-extension:/i;

/** PAN-8213: a page where the operator may be signed in, of a vendor whose write access has one owner. Its cookies are a key. */
export function ownedVendorError(url: string): BrowserAgentError | null {
  if (!/^https?:/i.test(url)) return null;
  const vendor = canonicalVendor(url);
  const message = vendor === null ? null : ownedVendorRefusal([vendor]);
  return message === null ? null : new BrowserAgentError('browser_vendor_owned', message, { vendor });
}

const extensionPageError = () => new BrowserAgentError('extension_page', 'Agents cannot drive extension pages.');

/**
 * D-11: an agent never drives an extension page (its tab's URL now, or as the snapshot names it), nor one of a
 * vendor with one writer (PAN-8213).
 * Runs `work` on the live tab unless refused; the refusal is thrown after `withLiveTab` returns,
 * since errors thrown inside it come back as host errors.
 */
async function unlessExtensionPage<A>(
  target: TargetTab,
  withLiveTab: (work: (tab: ServerTab) => Promise<A>) => Promise<A>,
  work: (tab: ServerTab) => Promise<A>,
): Promise<A> {
  const snapshotUrl = target.snapshot.navStatus._tag === 'Idle' ? '' : target.snapshot.navStatus.url;
  if (target.forAgent === true && EXTENSION_PAGE.test(snapshotUrl)) throw extensionPageError();
  let refused: BrowserAgentError | null = null;
  const result = await withLiveTab((tab) => {
    if (target.forAgent === true) refused = EXTENSION_PAGE.test(tab.page.url()) ? extensionPageError() : ownedVendorError(tab.page.url());
    return refused ? Promise.resolve(undefined as A) : work(tab);
  });
  if (refused) throw refused as BrowserAgentError;
  return result;
}

export const capTimeout = (timeoutMs: number | undefined, fallback = BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS) =>
  Math.min(timeoutMs ?? fallback, BROWSER_AUTOMATION_MAX_TIMEOUT_MS);

const notFound = (tabId: string) => new BrowserAgentError('tab_not_found', `No browser tab ${tabId} is open for you.`);

const unattended = (snapshot: BrowserTabSnapshot) =>
  new BrowserAgentError(
    'browser_profile_unattended',
    `This tab uses ${snapshot.profileId} and nobody has it open. Open your own tab with browser_open, or ask the operator to open the browser pane.`,
  );

/** Maps a control-lane refusal to the PRD D-24 code the agent sees. */
export function controlError(cause: unknown): unknown {
  if (!(cause instanceof BrowserControlInterrupted)) return cause;
  if (cause.reason === 'humanControl') {
    return new BrowserAgentError('browser_human_control', HUMAN_CONTROL_MESSAGE);
  }
  if (cause.reason === 'agentMismatch') return new BrowserAgentError('browser_agent_mismatch', 'Another agent is driving this tab. Open your own tab with browser_open.');
  return new BrowserAgentError('browser_interrupted', 'Browser control changed. Take a new snapshot.');
}

const signInPending = () =>
  new BrowserAgentError(
    'browser_sign_in_pending',
    'A person is signing in on this tab. If you asked for it, call sign_in_wait or end your turn: Overdeck tells you when it is over. For other work, open your own tab with browser_open.',
  );

/** The snapshot without what a sign-in may put into it: codes in the address, names in the title. */
function withoutPage(snapshot: BrowserTabSnapshot): BrowserTabSnapshot {
  if (snapshot.navStatus._tag === 'Idle') return snapshot;
  let origin = 'about:blank';
  try {
    origin = new URL(snapshot.navStatus.url).origin;
  } catch {
    // An address that does not parse says nothing safe.
  }
  return { ...snapshot, navStatus: { _tag: 'Success', url: origin, title: '' } };
}

const titleOf = (snapshot: BrowserTabSnapshot) => (snapshot.navStatus._tag === 'Idle' ? null : snapshot.navStatus.title);
const urlOf = (snapshot: BrowserTabSnapshot) => (snapshot.navStatus._tag === 'Idle' ? null : snapshot.navStatus.url);

/** PAN-6046 (§5.9): the pending passkey request as an agent sees it, with what to do about it. */
const agentPasskeyRequest = (tab: ServerTab) => {
  const request = passkeyRequestOf(tab);
  return request ? { origin: request.origin, message: formatBrowserPasskeyRequest(request.origin, 'browser_dialog accept:false') } : null;
};

export class AgentBrowser {
  constructor(private readonly deps: AgentBrowserDeps) {}

  /** The caller's in-scope tabs with their viewer counts. */
  async tabsInScope(caller: BrowserCaller): Promise<TargetTab[]> {
    const [tabs, viewers] = await Promise.all([this.deps.host.listTabs(), this.deps.host.viewerCounts()]);
    const reachable = tabs.filter((snapshot) => callerReaches(caller, snapshot.owner, snapshot));
    const signIns = this.deps.signInTabs?.(tabs);
    // One resolution per owner, not per tab.
    const profiles = new Map<string, Promise<string>>();
    const profileFor = (owner: BrowserTabOwner) => {
      const key = JSON.stringify(owner);
      let profile = profiles.get(key);
      if (!profile) profiles.set(key, (profile = this.deps.agentProfile(owner)));
      return profile;
    };
    return Promise.all(
      reachable.map(async (snapshot) => {
        const signIn = signIns?.has(snapshot.tabId) ?? false;
        return {
          snapshot: signIn ? withoutPage(snapshot) : snapshot,
          viewers: viewers.get(snapshot.tabId) ?? 0,
          foreignProfile: isForeignProfileTab(snapshot, await profileFor(snapshot.owner)),
          signIn,
        };
      }),
    );
  }

  /**
   * The tab a call targets: `tabId` (in scope, else 404), or the current tab (D-6). An agent may
   * use a foreign-profile tab only while a person has it open (D-9). Refused during a sign-in
   * (PAN-7797), except with `duringSignIn`, for what neither reads nor drives the page.
   */
  async resolveTarget(caller: BrowserCaller, tabId: string | undefined, options: { readonly duringSignIn?: boolean } = {}): Promise<TargetTab> {
    const tabs = await this.tabsInScope(caller);
    const usable = (tab: TargetTab) => caller.kind === 'operator' || !tab.foreignProfile || tab.viewers > 0;
    let target: TargetTab | undefined;
    if (tabId !== undefined) {
      target = tabs.find((tab) => tab.snapshot.tabId === tabId);
      if (!target) throw notFound(tabId);
      if (!usable(target)) throw unattended(target.snapshot);
    } else {
      const current = this.deps.sessions.currentTab(caller, tabs.filter(usable));
      target = tabs.find((tab) => tab.snapshot.tabId === current)!;
    }
    if (target.signIn && !options.duringSignIn) throw signInPending();
    this.deps.sessions.touch(caller, target.snapshot.tabId);
    return { ...target, forAgent: caller.kind === 'agent' };
  }

  /**
   * PAN-7797: work that was already running when a sign-in began (a long wait, an evaluate) must not
   * bring back, or name in an error, what the person types meanwhile.
   */
  private async unlessSignInBegan<A>(target: TargetTab, work: Promise<A>): Promise<A> {
    const { signInTabs } = this.deps;
    if (!signInTabs || target.signIn) return work;
    const [outcome] = await Promise.allSettled([work]);
    if (signInTabs(await this.deps.host.listTabs()).has(target.snapshot.tabId)) throw signInPending();
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  }

  /** A read on the observe lane: works while a person controls the tab. */
  runRead<A>(target: TargetTab, work: (tab: ServerTab) => Promise<A>): Promise<A> {
    return this.unlessSignInBegan(target, unlessExtensionPage(
      target,
      (live) => this.deps.host.withLiveTab(target.snapshot.tabId, live),
      (tab) => tab.control.observe(() => work(tab)),
    ));
  }

  /** A mutation: an agent claims the tab and runs on the agent lane; the operator on the system lane. */
  async runMutation<A>(caller: BrowserCaller, target: TargetTab, work: (tab: ServerTab) => Promise<A>, budgetMs?: number): Promise<A> {
    if (caller.kind === 'operator') return this.runTeardown(target, work);
    await this.deps.sessions.claim(caller, target.snapshot);
    // The agent lane takes an absolute `performance.now()` deadline for work still queued.
    const deadline = budgetMs === undefined ? undefined : performance.now() + budgetMs;
    try {
      return await this.unlessSignInBegan(target, unlessExtensionPage(
        { ...target, forAgent: true },
        (live) => this.deps.host.withLiveTab(target.snapshot.tabId, live),
        (tab) => tab.control.agent(caller.agentId, () => work(tab), deadline),
      ));
    } catch (cause) {
      throw controlError(cause);
    }
  }

  /**
   * PAN-6043 D-17: undoing what the caller set up (emulate reset, intercept disable, capture and
   * record stop) runs on the system lane with no claim, so it works while a person controls
   * the tab. The feature module checks the caller started what it ends.
   */
  runTeardown<A>(target: TargetTab, work: (tab: ServerTab) => Promise<A>): Promise<A> {
    return this.unlessSignInBegan(target, this.deps.host.withLiveTab(target.snapshot.tabId, (tab) => runOnSystemLane(tab, work)));
  }

  /** The effects host for one live tab (agent-effects.ts). */
  effectsHost(tab: ServerTab, pageChange?: ActionEffectsHost['pageChange']): ActionEffectsHost {
    return {
      tabId: tab.tabId,
      page: tab.page,
      observeTabEvents: this.deps.host.observeTabEvents,
      dialog: () => (tab.dialog ? { type: tab.dialog.type, message: tab.dialog.message } : null),
      fileChooser: () => (tab.fileChooser ? { multiple: tab.fileChooser.multiple, accept: tab.fileChooser.accept } : null),
      blockedPrints: () => blockedPrints(tab),
      passkeyRequest: () => agentPasskeyRequest(tab),
      ...(pageChange ? { pageChange } : {}),
    };
  }

  private async checkUrl(caller: BrowserCaller, url: string): Promise<string> {
    if (caller.kind === 'operator') return url;
    const checked = await checkAgentUrl(url, await this.deps.policy(), this.deps.lookup);
    if (!checked.ok) {
      throw new BrowserAgentError('browser_url_blocked', `Overdeck blocks this address in its browser (${checked.reason}).`, { url, reason: checked.reason });
    }
    return checked.url;
  }

  private summary(caller: BrowserCaller, tab: TargetTab): BrowserAutomationTabSummary {
    const { snapshot } = tab;
    return {
      tabId: snapshot.tabId,
      url: urlOf(snapshot),
      title: tab.signIn ? null : titleOf(snapshot),
      owner: snapshot.owner,
      profileId: snapshot.profileId,
      hidden: snapshot.hidden,
      visible: tab.viewers > 0,
      agent: snapshot.agent ?? null,
      ...(snapshot.openerTabId === undefined ? {} : { openerTabId: snapshot.openerTabId }),
      openedByCaller: this.deps.sessions.opened(caller, snapshot.tabId),
    };
  }

  async tabs(caller: BrowserCaller): Promise<BrowserAutomationTabSummary[]> {
    return (await this.tabsInScope(caller)).map((tab) => this.summary(caller, tab));
  }

  /**
   * The unsent notes of the caller's in-scope tabs (D-9): the named tab, else every in-scope tab
   * that has notes. Reads through `tabsInScope`, not `resolveTarget`: the operator's notes usually
   * sit on a tab the agent never opened (maybe a foreign-profile tab nobody views), and reading
   * notes drives nothing, so it neither touches the session nor needs a live page.
   */
  async notes(caller: BrowserCaller, tabId?: string): Promise<BrowserAutomationNotes> {
    const inScope = await this.tabsInScope(caller);
    const chosen = tabId === undefined ? inScope : inScope.filter((tab) => tab.snapshot.tabId === tabId);
    if (tabId !== undefined && chosen.length === 0) throw notFound(tabId);
    if (tabId !== undefined && chosen[0]!.signIn) throw signInPending();
    const read = this.deps.listNotes ?? ((id: string) => listStoredNotes(id));
    const tabs = await Promise.all(
      chosen.filter((tab) => !tab.signIn).map(async ({ snapshot }) => {
        const notes = await read(snapshot.tabId);
        return {
          tabId: snapshot.tabId,
          url: urlOf(snapshot) ?? notes[0]?.page.sanitizedUrl ?? '',
          title: titleOf(snapshot) ?? notes[0]?.page.title ?? '',
          notes,
          markdown: formatBrowserNotesAsMarkdown(notes, { includePageDetails: true }),
        };
      }),
    );
    return { tabs: tabId === undefined ? tabs.filter((tab) => tab.notes.length > 0) : tabs };
  }

  /** The tab an operation would act on, who controls it, and the caller's tabs. */
  async status(caller: BrowserCaller, tabId?: string): Promise<BrowserAutomationStatus> {
    const tabs = await this.tabs(caller);
    let target: TargetTab;
    try {
      target = await this.resolveTarget(caller, tabId, { duringSignIn: true });
    } catch (cause) {
      if (tabId === undefined && cause instanceof BrowserAgentError && (cause.code === 'browser_no_tab' || cause.code === 'browser_tab_required')) {
        return { tabId: null, url: null, title: null, loading: false, tabs };
      }
      throw cause;
    }
    return this.runRead(target, async (tab) => this.statusOf(caller, target, tab, tabs));
  }

  private statusOf(caller: BrowserCaller, target: TargetTab, tab: ServerTab, tabs: BrowserAutomationTabSummary[]): BrowserAutomationStatus {
    const { snapshot } = target;
    const owner = tab.control.controller !== null ? 'human' : tab.control.agentId !== null ? 'agent' : 'unclaimed';
    const viewport = tab.page.viewportSize();
    if (target.signIn) {
      // Neither a dialog's text, nor a load error's address, nor a download's name leaves a sign-in.
      return { tabId: snapshot.tabId, url: urlOf(snapshot), title: null, loading: tab.loading, visible: target.viewers > 0, profileId: snapshot.profileId, tabs };
    }
    return {
      tabId: snapshot.tabId,
      url: tab.page.url(),
      title: titleOf(snapshot),
      loading: tab.loading,
      visible: target.viewers > 0,
      ...(tab.loadError ? { loadError: tab.loadError } : {}),
      control: {
        owner,
        ownedByCaller: caller.kind === 'agent' && tab.control.agentId === caller.agentId,
        agent: tab.control.agentId === null ? null : { id: tab.control.agentId, label: tab.control.agentLabel ?? tab.control.agentId },
        generation: tab.control.generation,
      },
      dialog: tab.dialog
        ? { type: tab.dialog.type, message: tab.dialog.message, defaultValue: tab.dialog.defaultValue, ...(tab.dialog.authChallengeId ? { authChallengeId: tab.dialog.authChallengeId } : {}) }
        : null,
      fileChooser: tab.fileChooser ? { multiple: tab.fileChooser.multiple, accept: tab.fileChooser.accept } : null,
      // PAN-6046 (FR-12): a passkey or security key the page waits on, which an agent cannot provide.
      passkeyRequest: agentPasskeyRequest(tab),
      ...(viewport ? { viewport } : {}),
      profileId: snapshot.profileId,
      render: snapshot.render ?? 'server',
      // D-13: download URLs can carry signed tokens, so an agent never sees another profile's.
      ...(caller.kind === 'agent' && target.foreignProfile ? {} : { downloads: listTabDownloads(snapshot.tabId) }),
      ...(this.deps.environmentOf ? { environment: this.deps.environmentOf(tab) } : {}),
      tabs,
    };
  }

  /**
   * Opens a tab, or reuses the current one (`reuse` defaults to true). A new tab belongs to the
   * caller's primary scope, uses the agents profile, and is shown in the dashboard unless
   * `show: false`; a reused tab is shown only when asked.
   */
  async open(caller: BrowserCaller, input: BrowserAutomationOpenInput): Promise<BrowserAutomationStatus> {
    if (caller.kind === 'agent' && input.owner !== undefined) throw new BrowserAgentError('bad_request', 'owner is set from your identity.');
    if (input.url !== undefined && input.target !== undefined) throw new BrowserAgentError('bad_request', 'Give url or target, not both.');
    const requested = input.target === undefined ? input.url : environmentPortUrl(input.target);
    const url = requested === undefined ? undefined : await this.checkUrl(caller, requested);
    const newOwner: BrowserTabOwner = caller.kind === 'agent' ? caller.scopes[0]! : (input.owner ?? { kind: 'floating' });
    const profileId = caller.kind === 'agent' ? await this.deps.agentProfile(newOwner) : undefined;
    // D-24: an agent's new tabs run on the owner's default machine, and a tab on another machine
    // is reused only when the agent named it for a plain url.
    // D-25: a bridged caller's tabs always run on its own machine.
    const defaultHost =
      caller.kind === 'agent' && caller.requiredHost
        ? caller.requiredHost
        : caller.kind === 'agent' && profileId !== undefined
          ? (this.deps.defaultExecutionHost?.(newOwner, profileId) ?? null)
          : null;
    let reused: TargetTab | undefined;
    if (input.reuse !== false) {
      if (input.tabId !== undefined) reused = await this.resolveTarget(caller, input.tabId);
      else if (caller.kind === 'agent') reused = await this.resolveTarget(caller, undefined).catch(() => undefined);
      const named = input.tabId !== undefined && input.target === undefined;
      if (reused && defaultHost !== null && !named && !sameHost(reused.snapshot.executionHost, defaultHost)) reused = undefined;
      // PAN-6050: a streamed tab was asked for; the current desktop tab is not reused for it.
      if (reused && !named && input.render === 'server' && reused.snapshot.render === 'desktop') reused = undefined;
    }
    let tabId: string;
    let show: boolean;
    let owner: BrowserTabOwner;
    if (reused) {
      tabId = reused.snapshot.tabId;
      owner = reused.snapshot.owner;
      show = input.show === true;
      if (url !== undefined) {
        await this.runMutation(caller, reused, async (tab) => {
          await tab.page.goto(url, { waitUntil: 'commit', timeout: BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS });
        });
      }
    } else {
      owner = newOwner;
      await this.deps.sessions.prepareOpen(caller);
      const snapshot = await this.deps.host.openTab({
        owner,
        ...(url === undefined ? {} : { url }),
        ...(profileId === undefined ? {} : { profileId }),
        ...(defaultHost?.kind === 'linked' ? { executionHost: defaultHost } : {}),
        ...(input.render === 'server' ? { render: 'server' as const } : {}),
        opener: caller.kind === 'agent' ? 'agent' : 'person',
      });
      tabId = snapshot.tabId;
      this.deps.sessions.recordOpened(caller, tabId);
      show = input.show !== false;
    }
    if (show) this.deps.publishReveal({ tabId, owner, label: caller.label });
    return this.status(caller, tabId);
  }

  /** Closes a tab the agent opened or drives (the operator may close any tab). */
  async close(caller: BrowserCaller, tabId?: string): Promise<void> {
    const target = await this.resolveTarget(caller, tabId, { duringSignIn: true });
    const id = target.snapshot.tabId;
    if (caller.kind === 'agent' && !this.deps.sessions.opened(caller, id) && target.snapshot.agent?.id !== caller.agentId) {
      throw new BrowserAgentError('browser_agent_mismatch', 'You can close only tabs you opened or drive. Call browser_release to give a tab back.');
    }
    this.deps.sessions.release(caller, id);
    await this.deps.host.closeTab(id);
    this.deps.sessions.forgetTab(id);
  }

  /** Gives the tab back so a person or another agent can drive it. */
  async release(caller: BrowserCaller, tabId?: string): Promise<void> {
    const target = await this.resolveTarget(caller, tabId, { duringSignIn: true });
    this.deps.sessions.release(caller, target.snapshot.tabId);
  }

  /** goto, back, forward or reload, with effects. */
  async navigate(
    caller: BrowserCaller,
    input: BrowserAutomationNavigateInput,
  ): Promise<{ readonly status: BrowserAutomationStatus; readonly effects: BrowserAutomationEffects }> {
    const action = input.action ?? 'goto';
    const url = action === 'goto' ? await this.checkUrl(caller, input.url!) : undefined;
    const target = await this.resolveTarget(caller, input.tabId);
    const timeout = capTimeout(input.timeoutMs);
    const waitUntil = input.readiness === 'none' ? 'commit' : input.readiness === 'domContentLoaded' ? 'domcontentloaded' : 'load';
    const { effects } = await this.runMutation(caller, target, (tab) =>
      runWithActionEffects(
        this.effectsHost(tab),
        async (step: StepCheck) => {
          step();
          const options = { waitUntil, timeout } as const;
          if (action === 'goto') await tab.page.goto(url!, options);
          else if (action === 'back') await tab.page.goBack(options);
          else if (action === 'forward') await tab.page.goForward(options);
          else await tab.page.reload(options);
        },
        { expectUrl: input.expectUrl },
      ),
    );
    return { status: await this.status(caller, target.snapshot.tabId), effects };
  }

  /** Accepts or dismisses the pending dialog. Not queued: a click may be waiting on it. */
  async dialog(caller: BrowserCaller, input: BrowserAutomationDialogInput): Promise<BrowserAutomationStatus> {
    const target = await this.resolveTarget(caller, input.tabId);
    if (caller.kind === 'agent') await this.deps.sessions.claim(caller, target.snapshot);
    await this.deps.host.withLiveTab(target.snapshot.tabId, async (tab) => {
      if (caller.kind === 'agent' && !tab.control.agentCanActNow(caller.agentId)) {
        throw controlError(new BrowserControlInterrupted({ reason: tab.control.controller !== null ? 'humanControl' : 'agentMismatch' }));
      }
      if (!tab.dialog) {
        // PAN-6046 (FR-12): with no JavaScript dialog, accept:false cancels a pending passkey request.
        const passkey = passkeyRequestOf(tab);
        if (!passkey) throw new BrowserAgentError('bad_request', 'No dialog is open on this tab.');
        if (input.accept) {
          throw new BrowserAgentError(
            'bad_request',
            `${passkey.origin} is waiting for a passkey or security key, which you can't provide. Ask the user to finish it, or dismiss it with accept:false.`,
          );
        }
        await cancelPasskeyRequest(tab, passkey.requestId);
        return;
      }
      await resolveDialog(tab, {
        accept: input.accept,
        ...(input.promptText === undefined ? {} : { promptText: input.promptText }),
        ...(input.authChallengeId === undefined ? {} : { authChallengeId: input.authChallengeId }),
      });
    });
    return this.status(caller, target.snapshot.tabId);
  }

  /** Sets P3's viewport setting; every viewer follows (D-18). */
  async resize(caller: BrowserCaller, input: BrowserAutomationResizeInput): Promise<BrowserAutomationResizeResult> {
    const target = await this.resolveTarget(caller, input.tabId);
    const setting = resolveBrowserViewport(input);
    const viewport = await this.runMutation(
      caller,
      target,
      async (tab) => {
        await this.deps.host.adjust(target.snapshot.tabId, { viewport: setting });
        return tab.page.viewportSize();
      },
      capTimeout(input.timeoutMs),
    );
    return { tabId: target.snapshot.tabId, setting, ...(viewport ? { viewport } : {}) };
  }

  /** Emulates `prefers-color-scheme`; `system` clears it. */
  async appearance(caller: BrowserCaller, input: BrowserAutomationSetColorSchemeInput): Promise<BrowserAutomationSetColorSchemeResult> {
    const target = await this.resolveTarget(caller, input.tabId);
    // P3's display setting, so navigation re-applies it instead of resetting it.
    await this.runMutation(caller, target, async () => this.deps.host.adjust(target.snapshot.tabId, { appearance: input.colorScheme }));
    return { tabId: target.snapshot.tabId, colorScheme: input.colorScheme };
  }
}
