/**
 * The picture of a thing for the list of Home (PAN-8320): one for each version of its page, taken by the viewer of
 * the server in a tab of its own, and kept in `<OVERDECK_HOME>/thing-pictures`. It is a cache: a lost one is taken again.
 *
 * Not in the folder of the thing, where a new file would change the version of the page. Not from the tab beside the
 * conversation, whose size is the person's and where the game may run.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { INCOGNITO_BROWSER_PROFILE_ID } from '@overdeck/contracts';
import { Effect } from 'effect';

import { captureViewport } from '../../../lib/browser/agent-snapshot.js';
import { documentUrlForAddress } from '../../../lib/browser/documents/document-address.js';
import { documentAddressOf } from '../../../lib/browser/documents/document-grants.js';
import type { ServerBrowser } from '../../../lib/browser/server-browser.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { readThingPage, type ThingPage } from '../../../lib/overdeck/thing-result.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { viewerOf } from './thing-result-tab.js';
import { turnRuns } from './thing-turn.js';

/** The tile's 15:8. */
const SIZE = { width: 960, height: 512 };
const PICTURE_WIDTH = 640;
const LOAD_MS = 10_000;
/** After `load`, for what the page draws by itself. */
const DRAW_MS = 1_000;
/** A page that cannot be drawn must not open tabs in a loop. */
const AGAIN_AFTER_MS = 10 * 60_000;

type Browser = Pick<ServerBrowser['Service'], 'status' | 'openTab' | 'adjustTab' | 'navigate' | 'withLiveTab' | 'closeTab'>;

export interface StoredPicture {
  readonly version: string;
  readonly path: string;
}

export interface ThingPictures {
  /**
   * Takes a picture of this version of the page, when there is none yet and the viewer can. Ends when that is decided,
   * not when the picture is there. Never throws and never starts a download.
   */
  readonly want: (browser: Browser, conv: LegacyConversation, version: string) => Promise<void>;
  /** The newest picture of the thing in `cwd`, also of an older version. */
  readonly stored: (cwd: string) => Promise<StoredPicture | null>;
  /** A picture of this version is on its way. */
  readonly comes: (cwd: string, version: string) => boolean;
  /** Deletes the pictures of all other folders. */
  readonly keep: (cwds: readonly string[]) => Promise<void>;
}

export interface ThingPicturesDeps {
  readonly turnRuns: (conv: LegacyConversation) => Promise<boolean>;
}

const hashOf = (cwd: string) => createHash('sha256').update(cwd).digest('hex').slice(0, 16);
const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });

export function createThingPictures(deps: ThingPicturesDeps = { turnRuns: (conv) => turnRuns(conv, null) }): ThingPictures {
  /** By folder: the version whose picture is on its way, and the one that failed last. */
  const coming = new Map<string, string>();
  const failed = new Map<string, { readonly version: string; readonly at: number }>();
  const deciding = new Map<string, Promise<void>>();
  /** One picture at a time. */
  let last: Promise<unknown> = Promise.resolve();

  const home = () => join(getOverdeckHome(), 'thing-pictures');
  const filesOf = async (cwd: string) =>
    (await readdir(home()).catch(() => [])).filter((file) => file.startsWith(`${hashOf(cwd)}-`));
  // Windows does not delete a picture that is being read. The next one tries again, and `stored` takes the newest.
  const remove = (file: string) => rm(join(home(), file), { force: true }).catch(() => undefined);

  const stored = async (cwd: string): Promise<StoredPicture | null> => {
    const found = await Promise.all((await filesOf(cwd)).filter((file) => file.endsWith('.jpg')).map(async (file) => {
      const path = join(home(), file);
      return { path, version: basename(file, '.jpg').slice(hashOf(cwd).length + 1), at: (await stat(path).catch(() => null))?.mtimeMs ?? -1 };
    }));
    const newest = found.sort((a, b) => b.at - a.at)[0];
    return newest && newest.at >= 0 ? { version: newest.version, path: newest.path } : null;
  };

  /** At the limit, a new tab could close one of the person. Without an engine, it would start the download. */
  const hasRoom = async (browser: Browser): Promise<boolean> =>
    viewerOf(await Effect.runPromise(browser.status), { hitLimit: true }) === 'ready';

  const capture = async (browser: Browser, conv: LegacyConversation, page: ThingPage): Promise<Buffer> => {
    const address = pathToFileURL(page.path).href;
    const { tabId } = await Effect.runPromise(browser.openTab({
      owner: { kind: 'conversation', name: conv.name },
      profileId: INCOGNITO_BROWSER_PROFILE_ID,
      render: 'server',
      hidden: true,
    }));
    try {
      // Before the address: many games read the size only once, at their start.
      await Effect.runPromise(browser.adjustTab(tabId, { viewport: { _tag: 'Freeform', ...SIZE } }));
      await Effect.runPromise(browser.navigate(tabId, await documentUrlForAddress(address)));
      return await Effect.runPromise(browser.withLiveTab(tabId, async (tab) => {
        await tab.page.waitForLoadState('load', { timeout: LOAD_MS }).catch(() => undefined);
        await pause(DRAW_MS);
        // `navigate` does not fail, so this would be a picture of an error.
        if (documentAddressOf(tab.page.url()) !== address) throw new Error('The page did not open');
        return Buffer.from(await captureViewport(tab.cdp, { format: 'jpeg', quality: 80, maxWidth: PICTURE_WIDTH }), 'base64');
      }));
    } finally {
      await Effect.runPromise(Effect.ignore(browser.closeTab(tabId)));
    }
  };

  const store = async (cwd: string, version: string, picture: Buffer): Promise<void> => {
    const file = `${hashOf(cwd)}-${version}.jpg`;
    await mkdir(home(), { recursive: true });
    await writeFile(join(home(), `${file}.new`), picture);
    await rename(join(home(), `${file}.new`), join(home(), file));
    await Promise.all((await filesOf(cwd)).filter((other) => other !== file).map(remove));
  };

  const take = async (browser: Browser, conv: LegacyConversation): Promise<void> => {
    const { cwd } = conv;
    // Read again: this one may have waited for others.
    const page = await readThingPage(cwd, '');
    if (!page || await deps.turnRuns(conv) || !await hasRoom(browser)) return;
    coming.set(cwd, page.version);
    try {
      const picture = await capture(browser, conv, page);
      // Some programs write whole messages in the middle of a turn, so the page may be half made.
      if ((await readThingPage(cwd, ''))?.version !== page.version || await deps.turnRuns(conv)) return;
      await store(cwd, page.version, picture);
      failed.delete(cwd);
    } catch (error) {
      failed.set(cwd, { version: page.version, at: Date.now() });
      console.warn(`[thing-pictures] no picture for ${conv.name}:`, error);
    }
  };

  const decide = async (browser: Browser, conv: LegacyConversation, version: string): Promise<void> => {
    const { cwd } = conv;
    const fault = failed.get(cwd);
    if (fault?.version === version && Date.now() - fault.at < AGAIN_AFTER_MS) return;
    if ((await stored(cwd))?.version === version || await deps.turnRuns(conv) || !await hasRoom(browser)) return;
    coming.set(cwd, version);
    last = last.then(() => take(browser, conv))
      .catch((error: unknown) => console.warn(`[thing-pictures] no picture for ${conv.name}:`, error))
      .finally(() => coming.delete(cwd));
  };

  return {
    stored,
    comes: (cwd, version) => coming.get(cwd) === version,
    want: (browser, conv, version) => {
      if (coming.has(conv.cwd)) return Promise.resolve();
      const running = deciding.get(conv.cwd);
      if (running) return running;
      const mine = decide(browser, conv, version)
        .catch((error: unknown) => console.warn(`[thing-pictures] not asked for ${conv.name}:`, error))
        .finally(() => deciding.delete(conv.cwd));
      deciding.set(conv.cwd, mine);
      return mine;
    },
    keep: async (cwds) => {
      const mine = new Set(cwds.map(hashOf));
      const files = await readdir(home()).catch(() => []);
      await Promise.all(files.filter((file) => !mine.has(file.slice(0, 16))).map(remove));
    },
  };
}

let shared: ThingPictures | null = null;
/** The process's pictures. */
export const sharedThingPictures = (): ThingPictures => (shared ??= createThingPictures());
