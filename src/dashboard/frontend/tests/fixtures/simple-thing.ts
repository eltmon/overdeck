/** A dashboard on a new home that makes things with the stand-in programs and shows them in the real viewer (PAN-8319). */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';
import { endConversations, makeStandInAccounts, type StandInAccounts } from './stand-in-accounts.js';

export interface ThingDashboard {
  accounts: StandInAccounts;
  /** The folder of the test. Nothing outside it is written. */
  root: string;
  /** The folder of a thing. */
  folder: (name: string) => string;
  open: (browser: Browser, path: string, viewport: { width: number; height: number }) => Promise<Page>;
  /** Writes `text` on the first screen, sends it, and waits for its conversation. */
  ask: (page: Page, text: string) => Promise<void>;
  /** The title of the page in a tab of the viewer. */
  tabTitle: (tabId: string) => Promise<string>;
  /** Whether that page is there: `Success`, `Loading`, `LoadFailed`. */
  tabStatus: (tabId: string) => Promise<string>;
  get: (path: string) => Promise<Response>;
  baseUrl: string;
  /** What the server printed until now. */
  output: () => string;
  stop: () => Promise<void>;
}

/** `viewer: false`: this computer has none, and none is downloaded. */
export async function startThingDashboard(name: string, { viewer = true }: { viewer?: boolean } = {}): Promise<ThingDashboard> {
  const root = mkdtempSync(join(tmpdir(), `${name} Jörg `));
  const accounts = makeStandInAccounts(root);
  accounts.signIn('claude');
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  // The runners of CI block the sandbox of Chromium. Only this home goes without it.
  writeFileSync(join(home, 'config.yaml'), 'browser:\n  sandbox: false\n');
  const noViewer = join(root, 'no-viewer');
  mkdirSync(noViewer);
  const env = viewer
    // The stand-ins have another home folder, and the viewer is in the real one.
    ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright') }
    : { PLAYWRIGHT_BROWSERS_PATH: noViewer, OVERDECK_PUBLIC_LINK_ONLY: '1' };
  const dashboard: IsolatedDashboard = await startIsolatedDashboard({ simpleView: true, home, env: { ...accounts.env, ...env } });
  const { baseUrl } = dashboard;
  const headers = { 'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(), origin: baseUrl };
  const get = (path: string) => fetch(`${baseUrl}${path}`, { headers });
  const statusOf = async (tabId: string) => (await (await get(`/api/browser/tabs/${tabId}`)).json() as BrowserTabSnapshot).navStatus;
  return {
    accounts, root, baseUrl, get, output: dashboard.output,
    folder: (thing) => join(accounts.env.HOME, 'Overdeck', thing),
    open: async (browser, path, viewport) => {
      const page = await (await browser.newContext({ viewport })).newPage();
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
      return page;
    },
    ask: async (page, text) => {
      await expect(page.getByText('You are signed in with Claude.')).toBeVisible({ timeout: 60_000 });
      await page.getByTestId('home-composer-input').click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/conv\/[^/?#]+/, { timeout: 120_000 });
    },
    tabStatus: async (tabId) => (await statusOf(tabId))._tag,
    tabTitle: async (tabId) => {
      const navStatus = await statusOf(tabId);
      return 'title' in navStatus ? navStatus.title : navStatus._tag;
    },
    stop: async () => {
      await endConversations(dashboard);
      await dashboard.stop();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** The conversation in the simple view. */
export const talk = (page: Page): Locator => page.locator('[data-component="simple-conversation"]');
/** The thing beside it. */
export const thing = (page: Page): Locator => page.locator('[data-component="thing-result"]');

/** The id of the tab that the page asks for next. Call it before the page can ask. */
export async function nextTab(page: Page): Promise<string> {
  const answer = await page.waitForResponse((response) => response.url().endsWith('/result/tab') && response.ok(), { timeout: 120_000 });
  return (await answer.json() as { tabId: string }).tabId;
}
