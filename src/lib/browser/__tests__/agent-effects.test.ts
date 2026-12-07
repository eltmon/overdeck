import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserTabEvent, BrowserTabSnapshot } from '@overdeck/contracts';

import {
  NAVIGATION_SETTLE_MS,
  QUIET_BUDGET_MS,
  runWithActionEffects,
  type ActionEffectsHost,
} from '../agent-effects.js';
import { answerAgentFileChooser, installFileChooser } from '../file-chooser.js';

// PAN-6042 WI-11: action effects (ported Orca settle) against a fake Playwright page; fake timers.

function fakePage(initial = { url: 'https://example.com/a', title: 'A' }) {
  const emitter = new EventEmitter();
  const mainFrame = {};
  const state = { ...initial };
  const page = Object.assign(emitter, {
    url: () => state.url,
    title: vi.fn(async () => state.title),
    mainFrame: () => mainFrame,
    evaluate: vi.fn(async () => true),
  });
  const navigation = (url: string) => ({
    isNavigationRequest: () => true,
    frame: () => mainFrame,
    url: () => url,
    failure: () => null,
  });
  return { page, state, mainFrame, navigation };
}

function host(fake: ReturnType<typeof fakePage>, extra: Partial<ActionEffectsHost> = {}) {
  const listeners = new Set<(event: BrowserTabEvent) => void>();
  const value: ActionEffectsHost = {
    tabId: 'tab-1',
    page: fake.page as unknown as ActionEffectsHost['page'],
    observeTabEvents: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dialog: () => null,
    fileChooser: () => null,
    ...extra,
  };
  return { value, emit: (event: BrowserTabEvent) => listeners.forEach((listener) => listener(event)) };
}

const popupSnapshot = (tabId: string, url: string): BrowserTabSnapshot => ({
  tabId,
  owner: { kind: 'issue', issueId: 'PAN-1' },
  profileId: 'agents',
  navStatus: { _tag: 'Loading', url, title: '' },
  lifecycle: { _tag: 'Live' },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  openerTabId: 'tab-1',
  agent: null,
  createdAt: 't',
  updatedAt: 't',
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runWithActionEffects', () => {
  it('reports the URL and title change of a click that navigates', async () => {
    const fake = fakePage();
    const { value } = host(fake, { pageChange: async () => ({ added: ['- heading "B"'], removed: [] }) });
    const running = runWithActionEffects(value, async () => {
      fake.page.emit('request', fake.navigation('https://example.com/b'));
      fake.state.url = 'https://example.com/b';
      fake.state.title = 'B';
      setTimeout(() => fake.page.emit('domcontentloaded'), 200);
      return 'clicked';
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const { result, effects } = await running;
    expect(result).toBe('clicked');
    expect(effects).toMatchObject({
      url: { from: 'https://example.com/a', to: 'https://example.com/b' },
      title: { from: 'A', to: 'B' },
      page: { added: ['- heading "B"'], removed: [] },
      loading: false,
      settled: true,
    });
  });

  it('reports a popup adopted as a tab, a blocked popup, a console error and the open dialog', async () => {
    const fake = fakePage();
    const { value, emit } = host(fake, { dialog: () => ({ type: 'confirm', message: 'Sure?' }) });
    const running = runWithActionEffects(value, async () => {
      emit({ type: 'opened', tabId: 'tab-2', createdAt: 't', serverEpoch: 'e', revision: 2, snapshot: popupSnapshot('tab-2', 'https://example.com/popup') });
      emit({ type: 'popupBlocked', tabId: 'tab-1', createdAt: 't', serverEpoch: 'e', revision: 3, reason: 'tab_limit_reached' });
      fake.page.emit('console', { type: () => 'error', text: () => 'boom' });
      fake.page.emit('console', { type: () => 'log', text: () => 'fine' });
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const { effects } = await running;
    expect(effects).toMatchObject({
      newTabs: [{ tabId: 'tab-2', url: 'https://example.com/popup' }],
      blockedPopups: 1,
      consoleErrors: ['boom'],
      dialog: { type: 'confirm', message: 'Sure?' },
      fileChooser: null,
    });
    expect(effects.url).toBeUndefined();
    expect(effects.page).toBeUndefined();
  });

  it('reports the window.print() calls refused during the action (PAN-6043 D-12)', async () => {
    const fake = fakePage();
    let refused = 3;
    const { value } = host(fake, { blockedPrints: () => refused });
    const running = runWithActionEffects(value, async () => {
      refused += 2;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await running).effects.blockedPrints).toBe(2);
    const without = runWithActionEffects(host(fakePage()).value, async () => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await without).effects.blockedPrints).toBe(0);
  });

  it('reports the passkey request the page waits on after the action (PAN-6046)', async () => {
    const request = { origin: 'https://a.test', message: 'm' };
    const running = runWithActionEffects(host(fakePage(), { passkeyRequest: () => request }).value, async () => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await running).effects.passkeyRequest).toEqual(request);
    const without = runWithActionEffects(host(fakePage()).value, async () => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await without).effects.passkeyRequest).toBeUndefined();
  });

  it('refuses before the first step when the tab is not at expectUrl', async () => {
    const fake = fakePage();
    const action = vi.fn(async () => undefined);
    await expect(runWithActionEffects(host(fake).value, action, { expectUrl: 'https://example.com/other' })).rejects.toMatchObject({
      code: 'browser_expected_url_mismatch',
      detail: { url: 'https://example.com/a', expected: 'https://example.com/other', mayHaveStarted: false },
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('says a later step may have started when the tab leaves expectUrl mid-action', async () => {
    const fake = fakePage();
    const failure = runWithActionEffects(
      host(fake).value,
      async (step) => {
        step();
        fake.state.url = 'https://example.com/moved';
        step();
      },
      { expectUrl: 'https://example.com/a' },
    );
    await expect(failure).rejects.toMatchObject({ detail: { mayHaveStarted: true } });
  });

  it('stops at 5 750 ms with loading true and settled false when the navigation never finishes', async () => {
    const fake = fakePage();
    let settledAt = 0;
    const running = runWithActionEffects(host(fake).value, async () => {
      fake.page.emit('request', fake.navigation('https://slow.example/'));
    }).then((outcome) => {
      settledAt = Date.now();
      return outcome;
    });
    const started = Date.now();
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS + QUIET_BUDGET_MS);
    const { effects } = await running;
    expect(effects).toMatchObject({ loading: true, settled: false });
    expect(settledAt - started).toBeLessThanOrEqual(NAVIGATION_SETTLE_MS + QUIET_BUDGET_MS);
  });

  it('counts downloads, which end the navigation', async () => {
    const fake = fakePage();
    const running = runWithActionEffects(host(fake).value, async () => {
      fake.page.emit('request', fake.navigation('https://example.com/file.zip'));
      fake.page.emit('download', {});
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await running).effects).toMatchObject({ downloads: 1, loading: false });
  });
});

describe('agent file chooser (PAN-6042 §5.6)', () => {
  function chooserTab(control: { controller: string | null; agentId: string | null }) {
    const page = new EventEmitter() as EventEmitter & { mainFrame: () => object };
    page.mainFrame = () => ({});
    const tab = { page, control, viewerSet: new Set(), fileChooser: null as unknown };
    installFileChooser(tab as never);
    const chooser = {
      element: () => ({ getAttribute: async () => 'image/*', evaluate: async () => true }),
      isMultiple: () => false,
      setFiles: vi.fn(async () => undefined),
    };
    return { tab, page, chooser };
  }

  it('holds a chooser for the assigned agent and lets it answer with files', async () => {
    vi.useRealTimers();
    const { tab, page, chooser } = chooserTab({ controller: null, agentId: 'agent-1' });
    page.emit('filechooser', chooser);
    await vi.waitFor(() => expect(tab.fileChooser).not.toBeNull());
    const file = (name: string) => ({ name, mimeType: '', buffer: Buffer.from(name) });
    expect(await answerAgentFileChooser(tab as never, 'agent-2', [file('a.png')])).toBe(false);
    expect(await answerAgentFileChooser(tab as never, 'agent-1', [file('a.png'), file('b.png')])).toBe(true);
    expect(chooser.setFiles).toHaveBeenCalledWith([file('a.png')]);
    expect(tab.fileChooser).toBeNull();
  });

  it('still drops a chooser when nobody can answer it', async () => {
    vi.useRealTimers();
    const { tab, page, chooser } = chooserTab({ controller: null, agentId: null });
    page.emit('filechooser', chooser);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tab.fileChooser).toBeNull();
  });
});
