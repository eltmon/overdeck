/** PAN-7797 WI-2: the watch over the tabs a person signs in on. Time runs on fake timers. */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServerTab } from '../host-types.js';
import { SessionControl } from '../session-control.js';
import { SIGN_IN_ASKER_CHECK_MS, SIGN_IN_TELL_AFTER_MS, SignInWatch, signInMessage, type SignInOutcome, type WatchedSignIn } from '../sign-in/watch.js';

const START = 'https://slack.com/signin';
const INSIDE = 'https://app.slack.com/client';

const signIn = (id: string, tabId = `tab-${id}`, extra: Partial<WatchedSignIn> = {}): WatchedSignIn => ({
  id, agentId: 'agent-pan-1', agentKind: 'agent', issueId: 'PAN-1', site: 'Slack', facts: { tabId, startOrigin: 'https://slack.com', doneUrl: null }, ...extra,
});

function fakeTab(tabId: string, url: string) {
  const state = { url, fields: 0 };
  const sent: string[] = [];
  const viewer = {
    id: `viewer-${tabId}`, canOperate: true, person: true, push: () => undefined, selectMenu: null, contextPoint: null,
    session: { send: vi.fn(async (method: string) => void sent.push(method)) },
    pressedKeys: new Map([['a', { key: 'a', code: 'KeyA' }]]), pressedButtons: new Map(), selectPress: null,
  };
  const frame = { locator: () => ({ count: async () => state.fields }), isDetached: () => false };
  const tab = {
    tabId,
    page: { url: () => state.url, frames: () => [frame] },
    control: new SessionControl(null),
    viewerSet: new Set([viewer]),
    dialog: null, fileChooser: null, externalApp: null, design: null,
    loading: false, loadError: undefined, navigationGeneration: 1,
    consoleEntries: [{ text: 'x' }], networkEntries: [{ url: 'x' }],
  };
  return {
    tab: tab as unknown as ServerTab,
    raw: tab,
    sent,
    personTakes: () => void tab.control.take(viewer.id).catch(() => undefined),
    goes: (next: string, fields = 0) => { state.url = next; state.fields = fields; tab.navigationGeneration += 1; },
  };
}

function setup(stored: WatchedSignIn[] = []) {
  const tabs = new Map<string, ReturnType<typeof fakeTab>>();
  const openers = new Map<string, string>();
  const unloaded = new Set<string>();
  const pending = new Map(stored.map((request) => [request.id, request]));
  const settled: Array<[string, SignInOutcome]> = [];
  const log: string[] = [];
  const unprotect = vi.fn();
  const askerEnded = vi.fn(async () => false);
  const notify = vi.fn(async () => undefined);
  const ifLive = vi.fn(async (tabId: string, work: (tab: ServerTab) => Promise<unknown>) => {
    const live = tabs.get(tabId);
    if (live) return { live: true, value: await work(live.tab) };
    return { live: false };
  });
  const protect = vi.fn(async () => unprotect);
  const move = vi.fn();
  const openAgain = vi.fn(async () => { open('tab-new', START); return 'tab-new'; });
  const make = () => new SignInWatch({
    store: {
      pending: () => [...pending.values()],
      settle: (id, outcome) => {
        const request = pending.get(id);
        if (!request) return false;
        const tab = tabs.get(request.facts.tabId)?.raw;
        log.push(`settled with ${tab?.control.controller ?? 'nobody'} in control and ${tab ? tab.consoleEntries.length + tab.networkEntries.length : 0} entries`);
        pending.delete(id);
        settled.push([id, outcome]);
        return true;
      },
      move,
    },
    tabs: {
      list: async () => [...tabs.keys(), ...unloaded].map((tabId) => ({ tabId, ...(openers.has(tabId) ? { openerTabId: openers.get(tabId) } : {}) }) as BrowserTabSnapshot),
      ifLive: ifLive as never,
      protect,
      openAgain,
    },
    askerEnded,
    notify,
    warn: (message) => void log.push(message),
  });
  const open = (tabId: string, url: string, opener?: string) => {
    const tab = fakeTab(tabId, url);
    tabs.set(tabId, tab);
    if (opener) openers.set(tabId, opener);
    return tab;
  };
  const ask = async (watch: SignInWatch, request: WatchedSignIn, release: (tabId: string) => void = () => undefined) => {
    pending.set(request.id, request);
    await watch.start(request, release);
  };
  return { make, open, ask, tabs, unloaded, pending, settled, log, unprotect, askerEnded, notify, ifLive, protect, move, openAgain };
}

const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1_000);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('when a sign-in is over', () => {
  it('ends after 3 s in a row away from the sign-in, not on a code page, a "check your mail" page or a second page', async () => {
    const env = setup();
    const tab = env.open('tab-a', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    tab.personTakes();
    for (const [url, fields] of [['https://slack.com/z', 1], ['https://slack.com/check-your-email', 0], ['https://slack.com/confirm', 0]] as const) {
      tab.goes(url, fields);
      await seconds(10);
      expect(env.settled).toEqual([]);
    }
    tab.goes(INSIDE);
    await seconds(3);
    tab.goes('https://slack.com/verify');
    await seconds(1);
    tab.goes(INSIDE);
    await seconds(3);
    expect(env.settled).toEqual([]);
    await seconds(1);
    expect(env.settled).toEqual([['a', 'signed-in']]);
  });

  it('never ends on its own while nobody took control, or while the page loads', async () => {
    const env = setup();
    const tab = env.open('tab-a', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    tab.goes(INSIDE);
    await seconds(20);
    expect(env.settled).toEqual([]);
    tab.personTakes();
    tab.raw.loading = true;
    await seconds(20);
    expect(env.settled).toEqual([]);
    tab.raw.loading = false;
    await seconds(5);
    expect(env.settled).toEqual([['a', 'signed-in']]);
  });

  it('waits while a popup of the sign-in is open, but not for a tab that was open before', async () => {
    const env = setup();
    const tab = env.open('tab-a', START);
    env.open('docs', 'https://slack.com/help', 'tab-a');
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    tab.personTakes();
    env.open('google', 'https://accounts.example.com/', 'tab-a');
    tab.goes(INSIDE);
    await seconds(10);
    expect(env.settled).toEqual([]);
    env.tabs.delete('google');
    await seconds(5);
    expect(env.settled).toEqual([['a', 'signed-in']]);
  });

  it('counts a page that does not answer as still in the sign-in', async () => {
    const env = setup();
    const tab = env.open('tab-a', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    tab.personTakes();
    tab.goes(INSIDE);
    tab.raw.page.frames = () => [{ locator: () => ({ count: () => new Promise<number>(() => undefined) }), isDetached: () => false }];
    await seconds(20);
    expect(env.settled).toEqual([]);
  });
});

describe('the end', () => {
  it("ends the person's control and empties the entries of the tab and its popups before it settles", async () => {
    const env = setup();
    const tab = env.open('tab-a', START);
    const popup = env.open('google', 'https://accounts.example.com/', 'tab-a');
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    tab.personTakes();
    popup.personTakes();
    await watch.end('a', 'done');
    expect(env.log).toEqual(['settled with nobody in control and 0 entries']);
    expect(popup.raw.control.controller).toBeNull();
    expect(popup.raw.consoleEntries).toEqual([]);
    expect(popup.raw.networkEntries).toEqual([]);
    expect(tab.sent).toContain('Input.dispatchKeyEvent');
    expect(env.unprotect).toHaveBeenCalledOnce();
    expect(watch.blocked([])).toEqual(new Set());
  });

  it('settles tab-closed for a closed tab and leaves the other sign-in pending', async () => {
    const env = setup();
    env.open('tab-a', START);
    env.open('tab-b', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    await env.ask(watch, signIn('b'));
    env.tabs.delete('tab-a');
    watch.tabClosed('tab-a');
    await seconds(2);
    expect(env.settled).toEqual([['a', 'tab-closed']]);
    expect(watch.blocked([])).toEqual(new Set(['tab-b']));
  });

  it('settles Done and Decline of a tab without a page', async () => {
    const env = setup();
    env.unloaded.add('tab-a');
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    await watch.end('a', 'declined');
    expect(env.settled).toEqual([['a', 'declined']]);
  });

  it('settles expired, and tells nobody, when the asker has ended', async () => {
    const env = setup();
    env.open('tab-a', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    env.askerEnded.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(SIGN_IN_ASKER_CHECK_MS + SIGN_IN_TELL_AFTER_MS + 2_000);
    expect(env.settled).toEqual([['a', 'expired']]);
    expect(env.notify).not.toHaveBeenCalled();
  });

  it('lets go of a request that the store expired, and tells the agent', async () => {
    const env = setup();
    env.open('tab-a', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    env.pending.clear();
    await seconds(1);
    expect(watch.holds('tab-a')).toBe(false);
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);
    expect(env.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'Nobody signed in to Slack in 24 hours.');
  });
});

describe('telling the agent', () => {
  it('sends one message when nobody collected the result within 10 s, and none otherwise', async () => {
    const env = setup();
    env.open('tab-a', START);
    env.open('tab-b', START);
    const watch = env.make();
    await env.ask(watch, signIn('a'));
    await env.ask(watch, signIn('b'));
    await watch.end('a', 'done');
    await watch.end('b', 'done');
    watch.collected('b');
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS - 1);
    expect(env.notify).not.toHaveBeenCalled();
    await seconds(60);
    expect(env.notify).toHaveBeenCalledOnce();
    expect(env.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), signInMessage('done', 'Slack', 'tab-a'));
  });
});

describe('the block', () => {
  it('is on before the tab is prepared, and covers popups of popups, also when the one between is gone', async () => {
    const env = setup();
    env.open('tab-a', START);
    const watch = env.make();
    const released: string[] = [];
    const starting = env.ask(watch, signIn('a'), (tabId) => void released.push(tabId));
    expect(watch.blocked([])).toEqual(new Set(['tab-a']));
    await starting;
    expect(released).toEqual(['tab-a']);
    watch.tabOpened({ tabId: 'p1', openerTabId: 'tab-a' } as BrowserTabSnapshot);
    watch.tabOpened({ tabId: 'p2', openerTabId: 'p1' } as BrowserTabSnapshot);
    watch.tabOpened({ tabId: 'other', openerTabId: 'tab-z' } as BrowserTabSnapshot);
    expect(watch.blocked([])).toEqual(new Set(['tab-a', 'p1', 'p2']));
  });
});

describe('without a request, and after a restart', () => {
  it('runs no timer without a pending request', async () => {
    const env = setup();
    env.open('tab-a', START);
    const watch = env.make();
    expect(vi.getTimerCount()).toBe(0);
    await env.ask(watch, signIn('a'));
    expect(vi.getTimerCount()).toBe(1);
    await watch.end('a', 'done');
    watch.collected('a');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('watches a stored request again without loading its tab, and needs a person again', async () => {
    const env = setup([signIn('a')]);
    env.unloaded.add('tab-a');
    const watch = env.make();
    expect(watch.blocked([])).toEqual(new Set(['tab-a']));
    await seconds(5);
    expect(env.protect).not.toHaveBeenCalled();
    expect(env.settled).toEqual([]);

    env.unloaded.delete('tab-a');
    const tab = env.open('tab-a', START);
    await seconds(2);
    expect(env.protect).toHaveBeenCalledExactlyOnceWith('tab-a', 'sign-in');
    tab.goes(INSIDE);
    await seconds(10);
    expect(env.settled).toEqual([]);
    tab.personTakes();
    await seconds(5);
    expect(env.settled).toEqual([['a', 'signed-in']]);
  });

  it('keeps a stored request whose tab is gone, opens its site once for all who ask, and goes on there', async () => {
    const env = setup([signIn('a')]);
    const watch = env.make();
    await seconds(120);
    expect(env.settled).toEqual([]);
    expect(env.openAgain).not.toHaveBeenCalled();

    expect(await Promise.all([watch.tabFor('a'), watch.tabFor('a')])).toEqual(['tab-new', 'tab-new']);
    expect(env.openAgain).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'a' }));
    expect(env.move).toHaveBeenCalledExactlyOnceWith('a', 'tab-new');
    expect([watch.holds('tab-new'), watch.holds('tab-a')]).toEqual([true, false]);
    expect(await watch.tabFor('a')).toBe('tab-new');

    const tab = env.tabs.get('tab-new')!;
    tab.personTakes();
    await seconds(1);
    tab.goes(INSIDE);
    await seconds(5);
    expect(env.settled).toEqual([['a', 'signed-in']]);
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);
    expect(env.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), signInMessage('signed-in', 'Slack', 'tab-new'));
    expect(await watch.tabFor('a')).toBeNull();
  });

  it('opens nothing for a tab that is there but has no page, and tries again after a refusal', async () => {
    const env = setup([signIn('a'), signIn('b')]);
    env.unloaded.add('tab-a');
    const watch = env.make();
    expect(await watch.tabFor('a')).toBe('tab-a');
    expect(env.openAgain).not.toHaveBeenCalled();
    env.openAgain.mockRejectedValueOnce(new Error('limit'));
    await expect(watch.tabFor('b')).rejects.toThrow('limit');
    expect(await watch.tabFor('b')).toBe('tab-new');
  });
});

it('logs only the kind of an error', async () => {
  const env = setup();
  const tab = env.open('tab-a', START);
  const watch = env.make();
  await env.ask(watch, signIn('a'));
  tab.personTakes();
  tab.raw.page.url = () => { throw new TypeError('https://slack.com/?code=1234'); };
  await seconds(1);
  expect(env.log).toEqual(['[sign-in] could not look at the tab: TypeError']);
});
