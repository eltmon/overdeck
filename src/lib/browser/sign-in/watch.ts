/**
 * Watches the tabs a person signs in on for an agent (PAN-7797 WI-2).
 *
 * From `start` until the end, agents are kept off the tab and off every tab opened from it
 * (`blocked`, read by `AgentBrowser`): reads work while a person controls a tab, so without this an
 * agent could take a picture of a typed code. The tab is not freed or closed for being idle.
 *
 * One 1 s interval looks at all pending sign-ins, and none runs without one. A look never loads a
 * tab, so a dashboard start does not start Chromium. It reads the page only once a person has
 * controlled the tab, and ends the request when the page has stayed away from the sign-in for 3 s
 * (`finish.ts`). Done, Decline, a closed tab and the end of the asker take the same way out: first
 * the person's control ends and the page's console and network entries go (a redirect carries
 * codes), only then the request is settled, which lets agents in again.
 *
 * No rule closes a tab that waits for a person (`holds`), also not after a restart. If it is gone all
 * the same, the request stays, and `tabFor` opens the site again for whoever wants to sign in.
 *
 * Nothing here logs or passes on an address, a title or a value of the page: a warning names only
 * the kind of an error, and the message to the agent only the site it named itself.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';

import type { SignInFacts } from '../../overdeck/agent-request-records.js';
import { endAgentObservations } from '../agent-observe-end.js';
import type { ServerTab, ViewerState } from '../host-types.js';
import { controllingViewer, releaseControl } from '../tab-control.js';
import { releaseViewerInput } from '../viewer-input.js';
import { isSignedIn, looksLikeSignIn } from './finish.js';

export const SIGN_IN_LOOK_MS = 1_000;
export const SIGN_IN_QUIET_MS = 3_000;
export const SIGN_IN_ASKER_CHECK_MS = 60_000;
export const SIGN_IN_TELL_AFTER_MS = 10_000;
/** The longest a page may take to answer whether it shows a field. */
const FIELD_CHECK_MS = 2_000;
/** The longest the person's running input may hold up the end of a sign-in. */
const RELEASE_MS = 5_000;

const SIGN_IN_FIELDS = 'input[type="password"]:visible, input[autocomplete~="one-time-code"]:visible';

export type SignInOutcome = 'signed-in' | 'done' | 'declined' | 'tab-closed' | 'expired';

/** A pending sign-in request, as the watch sees it. */
export interface WatchedSignIn {
  readonly id: string;
  readonly agentId: string;
  readonly agentKind: 'agent' | 'conversation';
  readonly issueId: string | null;
  readonly site: string;
  readonly facts: SignInFacts;
}

export type LiveTabResult<A> = { readonly live: true; readonly value: A } | { readonly live: false };

export interface SignInWatchDeps {
  readonly store: {
    /** The pending sign-ins; also marks overdue ones `expired`. */
    readonly pending: () => readonly WatchedSignIn[];
    /** False when the request had already ended. */
    readonly settle: (id: string, outcome: SignInOutcome) => boolean;
    /** The request goes on in another tab. */
    readonly move: (id: string, tabId: string) => void;
  };
  readonly tabs: {
    readonly list: () => Promise<readonly BrowserTabSnapshot[]>;
    /** Runs `work` on the tab's page if it has one. Never loads the tab. */
    readonly ifLive: <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) => Promise<LiveTabResult<A>>;
    readonly protect: (tabId: string, reason: string) => Promise<() => void>;
    /** Opens the site of the request in a new tab that its agent reaches; the id of the tab. */
    readonly openAgain: (request: WatchedSignIn) => Promise<string>;
  };
  readonly askerEnded: (request: WatchedSignIn) => Promise<boolean>;
  /** Sends the result to an agent that is not waiting for it. */
  readonly notify: (request: WatchedSignIn, text: string) => Promise<void>;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

interface Armed {
  request: WatchedSignIn;
  /** The tab and every tab opened from it, directly or not. */
  readonly family: Set<string>;
  /** Tabs of the family that were open before the sign-in, so they say nothing about it. */
  readonly openBefore: Set<string>;
  /** False while `start` still prepares the tab. */
  ready: boolean;
  startedOnSignIn: boolean | null;
  personSeen: boolean;
  protection: { readonly tab: ServerTab; readonly end: () => void } | null;
  /** Since when, and on which navigation, the page has been away from the sign-in. */
  quiet: { readonly since: number; readonly generation: number } | null;
  askerCheckedAt: number;
  looking: boolean;
  opening: Promise<string> | null;
  ending: Promise<void> | null;
}

/** What the agent is told, by `sign_in_wait` or by message. */
export function signInMessage(outcome: SignInOutcome, site: string, tabId: string): string {
  switch (outcome) {
    case 'signed-in':
      return `The page left the sign-in to ${site}. Take a snapshot of tab ${tabId} to check, then go on.`;
    case 'done':
      return `The operator says the sign-in to ${site} is done. Take a snapshot of tab ${tabId} to check, then go on.`;
    case 'declined':
      return `The operator declined the sign-in to ${site}.`;
    case 'tab-closed':
      return `The tab was closed before the sign-in to ${site} was done. Open a new tab and ask again if you still need it.`;
    case 'expired':
      return `Nobody signed in to ${site} in 24 hours.`;
  }
}

/** `work`, or `fallback` when it fails or takes longer than `ms`. */
async function within<A>(ms: number, work: Promise<A>, fallback: A): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<A>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether any frame shows a password or one-time-code field. A page that does not answer counts as showing one. */
export async function hasSignInField(tab: Pick<ServerTab, 'page'>): Promise<boolean> {
  const counts = await Promise.all(tab.page.frames().map((frame) =>
    within(FIELD_CHECK_MS, frame.locator(SIGN_IN_FIELDS).count().catch(() => (frame.isDetached() ? 0 : 1)), 1)));
  return counts.some((count) => count > 0);
}

export class SignInWatch {
  private readonly armed = new Map<string, Armed>();
  /** Results nobody has collected yet, each with the timer that sends it. */
  private readonly untold = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: SignInWatchDeps) {
    this.now = deps.now ?? Date.now;
    for (const request of deps.store.pending()) this.arm(request).ready = true;
  }

  /**
   * Takes over a request that was stored just now. Agents are off the tab when this returns its
   * promise; `releaseClaim` then ends the asker's claim, so the first viewer gets control by itself.
   */
  async start(request: WatchedSignIn, releaseClaim: (tabId: string) => void): Promise<void> {
    const entry = this.arm(request);
    try {
      this.blocked(await this.deps.tabs.list());
      for (const tabId of entry.family) {
        if (tabId !== request.facts.tabId) entry.openBefore.add(tabId);
        releaseClaim(tabId);
        await this.deps.tabs.ifLive(tabId, async (tab) => {
          await endAgentObservations(tab);
          if (tabId !== request.facts.tabId) return;
          entry.startedOnSignIn = await this.isOnSignIn(tab);
          await this.protect(entry, tab);
        });
      }
    } catch (error) {
      this.warn('could not prepare the tab', error);
    } finally {
      entry.ready = true;
    }
  }

  /** The tabs agents are kept off, out of `tabs`: each sign-in's tab and every tab opened from it. */
  blocked(tabs: readonly BrowserTabSnapshot[]): ReadonlySet<string> {
    const blocked = new Set<string>();
    for (const { family } of this.armed.values()) {
      let before: number;
      do {
        before = family.size;
        for (const tab of tabs) if (tab.openerTabId !== undefined && family.has(tab.openerTabId)) family.add(tab.tabId);
      } while (family.size > before);
      for (const tabId of family) blocked.add(tabId);
    }
    return blocked;
  }

  /** Whether a pending sign-in needs this tab, so no rule may close it. */
  holds(tabId: string): boolean {
    return [...this.armed.values()].some((entry) => entry.family.has(tabId));
  }

  tabOpened(snapshot: BrowserTabSnapshot): void {
    if (this.armed.size > 0) this.blocked([snapshot]);
  }

  tabClosed(tabId: string): void {
    for (const { request } of this.armed.values()) if (request.facts.tabId === tabId) void this.end(request.id, 'tab-closed');
  }

  /**
   * The tab to sign in on, or null when the request is not pending. A tab that is gone is opened
   * again, once for everybody who asks at the same time.
   */
  async tabFor(id: string): Promise<string | null> {
    const entry = this.armed.get(id);
    if (!entry || entry.ending) return null;
    entry.opening ??= this.findOrOpen(entry).finally(() => { entry.opening = null; });
    const tabId = await entry.opening;
    return entry.ending ? null : tabId;
  }

  /** Ends a pending sign-in. Resolves once it is settled; at once when it is not pending. */
  end(id: string, outcome: SignInOutcome, options: { readonly tell?: boolean } = {}): Promise<void> {
    const entry = this.armed.get(id);
    if (!entry) return Promise.resolve();
    entry.ending ??= this.finish(entry, outcome, options.tell ?? true);
    return entry.ending;
  }

  /** The agent has read the result, so no message follows, also when the store expired it before the next look. */
  collected(id: string): void {
    void this.end(id, 'expired', { tell: false });
    clearTimeout(this.untold.get(id));
    this.untold.delete(id);
  }

  private arm(request: WatchedSignIn): Armed {
    const entry: Armed = {
      request,
      family: new Set([request.facts.tabId]),
      openBefore: new Set(),
      ready: false,
      startedOnSignIn: null,
      personSeen: false,
      protection: null,
      quiet: null,
      askerCheckedAt: this.now(),
      looking: false,
      opening: null,
      ending: null,
    };
    this.armed.set(request.id, entry);
    this.keepLooking();
    return entry;
  }

  private keepLooking(): void {
    if (this.armed.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (!this.timer) {
      this.timer = setInterval(() => this.lookAtAll(), SIGN_IN_LOOK_MS);
      this.timer.unref?.();
    }
  }

  private lookAtAll(): void {
    const pending = new Set(this.deps.store.pending().map((request) => request.id));
    for (const entry of this.armed.values()) {
      if (!pending.has(entry.request.id)) void this.end(entry.request.id, 'expired');
      if (!entry.ready || entry.looking || entry.ending) continue;
      entry.looking = true;
      void this.look(entry)
        .catch((error: unknown) => this.warn('could not look at the tab', error))
        .finally(() => { entry.looking = false; });
    }
  }

  private async look(entry: Armed): Promise<void> {
    const { id, facts } = entry.request;
    if (this.now() - entry.askerCheckedAt >= SIGN_IN_ASKER_CHECK_MS) {
      entry.askerCheckedAt = this.now();
      // A message would start an agent again that somebody stopped.
      if (await this.deps.askerEnded(entry.request)) return this.end(id, 'expired', { tell: false });
    }
    const tabs = await this.deps.tabs.list();
    this.blocked(tabs);
    const popupOpen = tabs.some(({ tabId }) => tabId !== facts.tabId && entry.family.has(tabId) && !entry.openBefore.has(tabId));
    const looked = await this.deps.tabs.ifLive(facts.tabId, async (tab) => {
      if (entry.protection?.tab !== tab) await this.protect(entry, tab);
      entry.startedOnSignIn ??= await this.isOnSignIn(tab);
      entry.personSeen ||= controllingViewer(tab)?.person === true;
      if (!entry.personSeen) return null;
      const generation = tab.navigationGeneration;
      const away = isSignedIn(facts, entry.startedOnSignIn, {
        url: tab.page.url(),
        loading: tab.loading || tab.loadError !== undefined,
        hasSignInField: await hasSignInField(tab),
        popupOpen,
      });
      return away && tab.navigationGeneration === generation ? generation : null;
    });
    if (!looked.live) {
      // Not loaded, or lost over a restart: the request waits. A tab that is closed says so (`tabClosed`).
      entry.quiet = null;
      return;
    }
    if (looked.value === null) entry.quiet = null;
    else if (entry.quiet?.generation !== looked.value) entry.quiet = { since: this.now(), generation: looked.value };
    else if (this.now() - entry.quiet.since >= SIGN_IN_QUIET_MS) await this.end(id, 'signed-in');
  }

  private async findOrOpen(entry: Armed): Promise<string> {
    const { id, facts } = entry.request;
    if ((await this.deps.tabs.list()).some(({ tabId }) => tabId === facts.tabId)) return facts.tabId;
    const tabId = await this.deps.tabs.openAgain(entry.request);
    this.deps.store.move(id, tabId);
    entry.request = { ...entry.request, facts: { ...facts, tabId } };
    entry.family.clear();
    entry.family.add(tabId);
    entry.openBefore.clear();
    entry.startedOnSignIn = null;
    entry.personSeen = false;
    entry.quiet = null;
    return tabId;
  }

  private async isOnSignIn(tab: ServerTab): Promise<boolean> {
    return looksLikeSignIn(tab.page.url()) || (await hasSignInField(tab));
  }

  /** Keeps Memory Saver off the page; a tab that got a new page needs it again. */
  private async protect(entry: Armed, tab: ServerTab): Promise<void> {
    entry.protection?.end();
    entry.protection = { tab, end: await this.deps.tabs.protect(tab.tabId, 'sign-in') };
  }

  private async finish(entry: Armed, outcome: SignInOutcome, tell: boolean): Promise<void> {
    const { request } = entry;
    await Promise.all([...entry.family].map((tabId) =>
      this.deps.tabs.ifLive(tabId, async (tab) => {
        const viewer = controllingViewer(tab) as ViewerState | undefined;
        if (viewer) await within(RELEASE_MS, releaseControl(tab, viewer, () => releaseViewerInput(viewer)), undefined);
        tab.consoleEntries.length = 0;
        tab.networkEntries.length = 0;
      }).catch((error: unknown) => this.warn('could not give the tab back', error))));
    entry.protection?.end();
    // Settling and lifting the block belong together: whoever waited for the result may use the tab.
    const settled = this.deps.store.settle(request.id, outcome);
    this.armed.delete(request.id);
    this.keepLooking();
    if (tell) this.tellLater(request, settled ? outcome : 'expired');
  }

  private tellLater(request: WatchedSignIn, outcome: SignInOutcome): void {
    const timer = setTimeout(() => {
      this.untold.delete(request.id);
      this.deps.notify(request, signInMessage(outcome, request.site, request.facts.tabId)).catch((error: unknown) => this.warn('could not tell the agent', error));
    }, SIGN_IN_TELL_AFTER_MS);
    timer.unref?.();
    this.untold.set(request.id, timer);
  }

  private warn(what: string, error: unknown): void {
    const warn = this.deps.warn ?? ((message: string) => console.warn(message));
    warn(`[sign-in] ${what}: ${error instanceof Error ? error.name : 'error'}`);
  }
}
