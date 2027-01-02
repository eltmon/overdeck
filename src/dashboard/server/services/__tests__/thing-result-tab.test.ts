/** PAN-8319 WI-1: one tab for each result, over the real browser host with a fake Chromium. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8319-tab-')));
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', ROOT);

const { hostHarness, settle, stopServerBrowser } = await import('../../../../lib/browser/__tests__/browser-host-fakes.js');
const { documentStays, revokeAllDocumentGrants } = await import('../../../../lib/browser/documents/document-grants.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { markBeganInSimpleView } = await import('../../../../lib/overdeck/home-view.js');
const { BrowserTabLimitError } = await import('../../../../lib/browser/server-browser.js');
const { createThingResultTabs, viewerOf } = await import('../thing-result-tab.js');

const NAME = 'conv-game';
const folder = join(ROOT, 'Overdeck', 'Space game');
const path = join(folder, 'index.html');

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, '<title>Star Hopper</title>');
  createConversation({ name: NAME, tmuxSession: NAME, cwd: folder, harness: 'claude-code' });
  markBeganInSimpleView(NAME);
});
afterEach(async () => {
  await stopServerBrowser();
  revokeAllDocumentGrants();
  closeOverdeckDatabase();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

async function setUp(options: Parameters<typeof hostHarness>[0] = {}) {
  const harness = hostHarness(options);
  const browser = await harness.host();
  const tabs = createThingResultTabs();
  let version = 'v1';
  const show = () => tabs.show(browser, NAME, async () => ({ path, version }));
  const page = () => harness.contexts.get('incognito')!.pagesOpened.at(-1)!;
  /** The fake page commits the address it was sent to. */
  const load = async () => {
    page().load(page().gotos.at(-1)!, 'Star Hopper');
    await settle();
  };
  return { harness, browser, tabs, show, page, load, change: (next: string) => { version = next; } };
}

describe('the tab of a result', () => {
  it('is one hidden, incognito, streamed tab for two calls at once', async () => {
    const { browser, show, harness, page } = await setUp();
    const [first, second] = await Promise.all([show(), show()]);
    expect(second).toBe(first);
    expect(harness.contexts.get('incognito')!.pagesOpened).toHaveLength(1);
    expect(documentStays(page().gotos[0]!)).toBe(true);

    const open = await Effect.runPromise(browser.listTabs({ includeHidden: true }));
    expect(open.tabs).toMatchObject([{ tabId: first, hidden: true, profileId: 'incognito', render: 'server', owner: { kind: 'conversation', name: NAME } }]);
    expect((await Effect.runPromise(browser.listTabs())).tabs).toEqual([]);
  });

  it('is reloaded once for a new version, and left alone without one', async () => {
    const { browser, show, load, change } = await setUp();
    const reload = vi.spyOn(browser, 'reload');
    const first = await show();
    await load();
    await show();
    expect(reload).not.toHaveBeenCalled();
    change('v2');
    expect(await Promise.all([show(), show()])).toEqual([first, first]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('comes back to the page when something else stands in the tab', async () => {
    const { show, load, page } = await setUp();
    const first = await show();
    await load();
    page().load('https://example.com/', 'Other');
    await settle();
    expect(await show()).toBe(first);
    expect(documentStays(page().gotos.at(-1)!)).toBe(true);
    expect(page().gotos).toHaveLength(2);
  });

  it('is a new one when the tab is gone', async () => {
    const { browser, show } = await setUp();
    const first = await show();
    await Effect.runPromise(browser.closeTab(first!));
    await settle();
    const second = await show();
    expect(second).not.toBe(first);
    expect((await Effect.runPromise(browser.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId)).toEqual([second]);
  });

  it('opens nothing without a page, and a failed call does not stop the next one', async () => {
    const { browser, tabs, show } = await setUp();
    expect(await tabs.show(browser, NAME, async () => null)).toBeNull();
    const failed = tabs.show(browser, NAME, async () => { throw new Error('disk'); });
    const next = show();
    await expect(failed).rejects.toThrow('disk');
    expect(await next).toEqual(expect.any(String));
  });

  it('remembers that too many tabs are open', async () => {
    const { browser, tabs, show } = await setUp({ config: { maxTabs: 1 } });
    const { tabId } = await Effect.runPromise(browser.openTab({ owner: { kind: 'floating' } }));
    await expect(show()).rejects.toBeInstanceOf(BrowserTabLimitError);
    expect(tabs.hitLimit(NAME)).toBe(true);
    expect(viewerOf(await Effect.runPromise(browser.status), { hitLimit: true })).toBe('cannot');
    await Effect.runPromise(browser.closeTab(tabId));
    await settle();
    expect(viewerOf(await Effect.runPromise(browser.status), { hitLimit: true })).toBe('ready');
    await show();
    expect(tabs.hitLimit(NAME)).toBe(false);
  });
});

describe('viewerOf', () => {
  const status = (reason: string | null, install?: string) => ({
    engine: reason === null ? { ok: true } : { ok: false, reason },
    tabs: { total: 0, live: 0, maxTabs: 20 },
    ...(install ? { install: { _tag: install } } : {}),
  }) as unknown as Parameters<typeof viewerOf>[0];

  it.each([
    [null, undefined, true, 'ready'],
    ['engine_installing', 'Running', false, 'getting'],
    ['engine_not_installed', 'Idle', true, 'getting'],
    ['engine_not_installed', 'Idle', false, 'cannot'],
    ['engine_not_installed', 'Failed', true, 'cannot'],
    ['sandbox_blocked', 'Idle', true, 'cannot'],
    ['missing_libraries', 'Succeeded', true, 'cannot'],
  ])('engine %s, install %s, automatic %s: %s', (reason, install, automatic, viewer) => {
    expect(viewerOf(status(reason, install), { hitLimit: false, automatic })).toBe(viewer);
  });
});
