/**
 * A dashboard on a new home that makes things with the stand-in programs and shows them in the real viewer (PAN-8319), and
 * that can start again on a later day (PAN-8320).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { openDatabase } from '../../../../lib/database/driver.js';
import { OVERDECK_DB_FILENAME } from '../../../../lib/overdeck/paths.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';
import { endConversations, makeStandInAccounts, type StandInAccounts } from './stand-in-accounts.js';

const DAY_MS = 86_400_000;

/** `older`: the names of more things, which were made one day before the other, the first one a day before now. */
interface Restart { daysLater: number; older?: readonly string[] }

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
  /**
   * The next start of the computer: no session is alive, and the home and the address are the same. What is there gets
   * older, because a false clock in the page would break its live parts.
   */
  restart: (options: Restart) => Promise<void>;
  stop: () => Promise<void>;
}

/** Things that were finished long ago. An active conversation without a transcript would count as being made. */
function writeOlderThings(db: ReturnType<typeof openDatabase>, folder: (name: string) => string, names: readonly string[]): void {
  names.forEach((name, index) => {
    mkdirSync(folder(name), { recursive: true });
    writeFileSync(join(folder(name), 'index.html'), `<!doctype html><meta charset="utf-8"><title>${name}</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;font:700 64px sans-serif;color:#fff;background:hsl(${index * 55} 45% 32%)">${name}</body>`);
    const then = Date.now() - (index + 1) * DAY_MS;
    db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, tmux_session, started_by, began_in_simple_view)
      VALUES (?, ?, ?, ?, ?, ?, 'ended', 'claude-code', 'claude-opus-5-6', ?, 'operator', 1)`).run(randomUUID(), `older-${index}`, name, folder(name), then, then, `conv-older-${index}`);
  });
}

/** `viewer: false`: this computer has none, and none is downloaded. `signedIn: false`: nobody has signed in to Claude. */
export async function startThingDashboard(
  name: string, { viewer = true, signedIn = true }: { viewer?: boolean; signedIn?: boolean } = {},
): Promise<ThingDashboard> {
  const root = mkdtempSync(join(tmpdir(), `${name} Jörg `));
  const accounts = makeStandInAccounts(root);
  if (signedIn) accounts.signIn('claude');
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  // The runners of CI block the sandbox of Chromium. Only this home goes without it.
  writeFileSync(join(home, 'config.yaml'), 'browser:\n  sandbox: false\n');
  const noViewer = join(root, 'no-viewer');
  mkdirSync(noViewer);
  const env = viewer ? {} : { PLAYWRIGHT_BROWSERS_PATH: noViewer, OVERDECK_PUBLIC_LINK_ONLY: '1' };
  const start = (port?: number): Promise<IsolatedDashboard> => startIsolatedDashboard({ simpleView: true, home, port, env: { ...accounts.env, ...env } });
  let dashboard = await start();
  const { baseUrl, port } = dashboard;
  const folder = (thing: string) => join(accounts.env.HOME, 'Overdeck', thing);
  const headers = { 'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(), origin: baseUrl };
  const get = (path: string) => fetch(`${baseUrl}${path}`, { headers });
  const statusOf = async (tabId: string) => (await (await get(`/api/browser/tabs/${tabId}`)).json() as BrowserTabSnapshot).navStatus;
  return {
    accounts, root, baseUrl, get, folder,
    output: () => dashboard.output(),
    open: async (browser, path, viewport) => {
      const page = await (await browser.newContext({ viewport })).newPage();
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
      return page;
    },
    ask: async (page, text) => {
      // Once something was made, the line about the account is gone.
      await expect(page.getByText('You are signed in with Claude.').or(page.getByRole('heading', { name: 'Welcome back.' }))).toBeVisible({ timeout: 60_000 });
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
    restart: async ({ daysLater, older = [] }) => {
      await endConversations(dashboard);
      await dashboard.stop({ keepHome: true });
      const db = openDatabase(join(home, OVERDECK_DB_FILENAME));
      db.prepare('UPDATE conversations SET created_at = created_at - ?').run(daysLater * DAY_MS);
      writeOlderThings(db, folder, older);
      db.close();
      dashboard = await start(port);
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
