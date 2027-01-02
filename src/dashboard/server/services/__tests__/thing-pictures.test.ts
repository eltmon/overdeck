/** PAN-8320 WI-2: one picture for each version of a page, over the real browser host with a fake Chromium. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { FakePage } from '../../../../lib/browser/__tests__/browser-host-fakes.js';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8320-picture-')));
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', ROOT);

const { hostHarness, settle, stopServerBrowser } = await import('../../../../lib/browser/__tests__/browser-host-fakes.js');
const { documentStays, revokeAllDocumentGrants } = await import('../../../../lib/browser/documents/document-grants.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { markBeganInSimpleView } = await import('../../../../lib/overdeck/home-view.js');
const { readThingPage } = await import('../../../../lib/overdeck/thing-result.js');
const { createThingPictures } = await import('../thing-pictures.js');

const PICTURES = join(ROOT, 'overdeck-home', 'thing-pictures');
const folder = (name: string) => join(ROOT, 'Overdeck', name);
const write = (name: string, text: string) => writeFileSync(join(folder(name), 'index.html'), text);
const files = () => { try { return readdirSync(PICTURES); } catch { return []; } };

function thing(name: string, title: string) {
  mkdirSync(folder(title), { recursive: true });
  write(title, `<title>${title}</title>`);
  createConversation({ name, tmuxSession: name, cwd: folder(title), harness: 'claude-code' });
  markBeganInSimpleView(name);
}
const versionOf = async (title: string) => (await readThingPage(folder(title), title))!.version;

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  thing('conv-game', 'Game');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  let runs = false;
  const pictures = createThingPictures({ turnRuns: async () => runs });
  const opened = () => harness.contexts.get('incognito')?.pagesOpened ?? [];
  const want = async (name = 'conv-game', title = 'Game') => pictures.want(browser, getConversationByName(name)!, await versionOf(title));
  const coming = async (title = 'Game') => pictures.comes(folder(title), await versionOf(title));
  return {
    harness, browser, pictures, opened, want, coming,
    work: (now: boolean) => { runs = now; },
    /** Waits for page `index` to be sent to its address. */
    sent: (index = 0): Promise<FakePage> => eventually(() => {
      const page = opened()[index];
      if (!page?.gotos.length) throw new Error(`page ${index} has no address yet`);
      return page;
    }, { advanceFakeTimers: false }),
    /** The page opens, and the second after it passes. */
    draw: async (page: FakePage) => {
      page.load(page.gotos.at(-1)!, 'Game');
      await settle();
    },
    /** Waits until no picture is on its way. */
    over: (title = 'Game') => eventually(async () => { if (await coming(title)) throw new Error('still on its way'); }),
  };
}

describe('the picture of a thing', () => {
  it('is taken once for two calls, in a hidden tab of its own that closes', async () => {
    const { browser, harness, opened, pictures, want, coming, sent, draw, over } = await setUp();
    const openTab = vi.spyOn(browser, 'openTab');
    await Promise.all([want(), want()]);
    expect(await coming()).toBe(true);
    const page = await sent();
    expect(openTab.mock.calls).toEqual([[{ owner: { kind: 'conversation', name: 'conv-game' }, profileId: 'incognito', render: 'server', hidden: true }]]);
    expect(documentStays(page.gotos[0]!)).toBe(true);
    await draw(page);
    await over();
    await want();

    expect(opened()).toHaveLength(1);
    expect(page.closed).toBe(true);
    expect((await Effect.runPromise(browser.listTabs({ includeHidden: true }))).tabs).toEqual([]);
    const picture = await pictures.stored(folder('Game'));
    expect(picture!.version).toBe(await versionOf('Game'));
    expect(readFileSync(picture!.path, 'utf8')).toBe('still');
    const shot = harness.contexts.get('incognito')!.cdps.get(page)!.sent.find(({ method }) => method === 'Page.captureScreenshot');
    expect(shot!.params).toMatchObject({ format: 'jpeg', quality: 80 });
    expect(readdirSync(folder('Game'))).toEqual(['index.html']);
  });

  it('gives the page its size before its address', async () => {
    const { browser, want, sent, draw, over } = await setUp();
    const order: unknown[] = [];
    const { adjustTab, navigate } = browser;
    vi.spyOn(browser, 'adjustTab').mockImplementation((id, change) => { order.push(change); return adjustTab(id, change); });
    vi.spyOn(browser, 'navigate').mockImplementation((id, url) => { order.push('address'); return navigate(id, url); });
    await want();
    await draw(await sent());
    await over();
    expect(order).toEqual([{ viewport: { _tag: 'Freeform', width: 960, height: 512 } }, 'address']);
  });

  it('is found again after a restart of the server, and replaced after a change', async () => {
    const { want, sent, draw, over, opened, pictures } = await setUp();
    await want();
    await draw(await sent());
    await over();
    const first = await pictures.stored(folder('Game'));
    expect(await createThingPictures().stored(folder('Game'))).toEqual(first);

    write('Game', '<title>A longer title</title>');
    expect(await pictures.stored(folder('Game'))).toEqual(first);
    await want();
    await draw(await sent(1));
    await over();
    expect(opened()).toHaveLength(2);
    expect((await pictures.stored(folder('Game')))!.version).toBe(await versionOf('Game'));
    expect(files()).toHaveLength(1);
  });

  it.each<[string, (set: Awaited<ReturnType<typeof setUp>>) => void]>([
    ['the page changes', () => write('Game', '<title>Another one</title>')],
    ['a turn begins', ({ work }) => work(true)],
  ])('is thrown away when %s meanwhile', async (_what, happen) => {
    const set = await setUp();
    const version = await versionOf('Game');
    await set.want();
    const page = await set.sent();
    happen(set);
    await set.draw(page);
    await eventually(() => expect([page.closed, set.pictures.comes(folder('Game'), version)]).toEqual([true, false]));
    expect(files()).toEqual([]);

    // That is no failure: the next call takes it.
    set.work(false);
    await set.want();
    await set.draw(await set.sent(1));
    await set.over();
    expect(files()).toHaveLength(1);
  });

  it('closes its tab after a failure, and tries again only after 10 minutes', async () => {
    const { browser, want, sent, coming, opened, over, draw } = await setUp();
    await want();
    const page = await sent();
    // Another page than its own: the address did not open.
    page.load('https://example.com/');
    await over();
    expect(page.closed).toBe(true);
    expect((await Effect.runPromise(browser.listTabs({ includeHidden: true }))).tabs).toEqual([]);
    expect(files()).toEqual([]);

    vi.setSystemTime(Date.now() + 9 * 60_000);
    await want();
    expect([await coming(), opened().length]).toEqual([false, 1]);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await want();
    await draw(await sent(1));
    await over();
    expect(files()).toHaveLength(1);
  });

  it('comes one after the other for two things', async () => {
    const { want, sent, draw, coming, over, opened } = await setUp();
    thing('conv-page', 'Page');
    await Promise.all([want(), want('conv-page', 'Page')]);
    expect([await coming(), await coming('Page')]).toEqual([true, true]);
    const first = await sent();
    expect(opened()).toHaveLength(1);
    await draw(first);
    await over();
    const second = await sent(1);
    expect(first.closed).toBe(true);
    await draw(second);
    await over('Page');
    expect(files()).toHaveLength(2);
  });

  it('opens no tab while a turn runs, without an engine, and at the limit of tabs', async () => {
    const busy = await setUp();
    busy.work(true);
    await busy.want();
    expect([await busy.coming(), busy.opened()]).toEqual([false, []]);
    await stopServerBrowser();

    const onEngineMissing = vi.fn();
    const none = await setUp({
      engine: { access: async () => { throw new Error('ENOENT'); } },
      deps: { engineInstaller: { state: () => ({ _tag: 'Idle' }), refusal: onEngineMissing, onEngineMissing } as never },
    });
    await none.want();
    expect([await none.coming(), none.opened()]).toEqual([false, []]);
    expect(onEngineMissing).not.toHaveBeenCalled();
    await stopServerBrowser();

    const full = await setUp({ config: { maxTabs: 1 } });
    const { tabId } = await Effect.runPromise(full.browser.openTab({ owner: { kind: 'floating' } }));
    await full.want();
    expect([await full.coming(), full.opened()]).toEqual([false, []]);
    expect((await Effect.runPromise(full.browser.listTabs())).tabs.map((tab) => tab.tabId)).toEqual([tabId]);
  });

  it('goes away with its folder, and the others stay', async () => {
    const { pictures, want, sent, draw, over } = await setUp();
    await want();
    await draw(await sent());
    await over();
    writeFileSync(join(PICTURES, '0123456789abcdef-1-1.jpg'), 'of a folder that is gone');
    await pictures.keep([folder('Game')]);
    expect(files()).toHaveLength(1);
    expect(await pictures.stored(folder('Game'))).not.toBeNull();
    await pictures.keep([]);
    expect(files()).toEqual([]);
  });
});
