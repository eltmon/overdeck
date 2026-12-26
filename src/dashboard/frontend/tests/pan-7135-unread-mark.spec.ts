/** PAN-7135: the unread mark in two browsers, and one write per finished turn, against a real built dashboard. */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { openDatabase, type SqliteDatabase } from '../../../lib/database/driver.js';
import { OVERDECK_DB_FILENAME } from '../../../lib/overdeck/paths.js';
import { sessionFilePath } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isGet, nextResponse } from './fixtures/next-response.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.setTimeout(420_000);

/** The list polls every 10 s, and its answer can come from the build before. */
const SOON = { timeout: 45_000 };
const HOUR = 3_600_000;
const TITLES = { alpha: 'Choose how long exported files are kept', beta: 'Build the export queue' };
const SESSIONS = { alpha: '7a1f0d52-0c1e-4c57-9f6e-1f2b7a5d9c01', beta: '7a1f0d52-0c1e-4c57-9f6e-1f2b7a5d9c02' };
type Name = keyof typeof TITLES;

const row = (page: Page, name: Name) => page.locator(`[data-conversation-name="${name}"]`);
const mark = (page: Page, name: Name) => row(page, name).getByTestId('unread-mark');
const listResponse = (page: Page) => nextResponse(page, isGet('/api/conversations'));

const record = (type: 'user' | 'assistant', atMs: number, text: string) => `${JSON.stringify({
  type, isSidechain: false, uuid: `${type}-${atMs}`, timestamp: new Date(atMs).toISOString(),
  message: type === 'user'
    ? { role: 'user', content: text }
    : { id: `msg-${atMs}`, role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
})}\n`;

test('a finished turn marks the conversation in both browsers until one of them opens it', async ({ browser }, testInfo) => {
  const home = testInfo.outputPath('home');
  const fakeHome = testInfo.outputPath('fake-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  // The path the server computes, under its HOME instead of this process's.
  const transcript = (name: Name) => join(fakeHome, relative(homedir(), sessionFilePath(home, SESSIONS[name])));
  let dashboard: IsolatedDashboard | undefined;
  let db: SqliteDatabase | undefined;
  // Each browser is its own context: separate storage, no shared session.
  const contexts = await Promise.all([1, 2].map(() => browser.newContext({ viewport: { width: 1200, height: 900 } })));
  const [one, two] = await Promise.all(contexts.map((context) => context.newPage())) as [Page, Page];
  try {
    dashboard = await startIsolatedDashboard({ home, env: { HOME: fakeHome } });
    db = openDatabase(join(home, OVERDECK_DB_FILENAME));
    const old = Date.now() - HOUR;
    for (const name of ['alpha', 'beta'] as const) {
      mkdirSync(dirname(transcript(name)), { recursive: true });
      writeFileSync(transcript(name), record('user', old, 'Go on.') + record('assistant', old + 1000, 'Done.'));
      db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, started_by)
        VALUES (?, ?, ?, ?, ?, ?, 'ended', 'claude-code', 'claude-opus-5-6', 'operator')`).run(name, name, TITLES[name], home, old, old + 1000);
      db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)')
        .run(name, 'claude-code', SESSIONS[name], old);
    }
    db.exec('CREATE TABLE read_writes (name TEXT)');
    db.exec(`CREATE TRIGGER count_read_writes AFTER UPDATE OF read_at, marked_unread ON conversations
      BEGIN INSERT INTO read_writes VALUES (NEW.name); END`);
    const writes = (name: Name) => db!.prepare('SELECT COUNT(*) AS n FROM read_writes WHERE name = ?').get<{ n: number }>(name)!.n;
    const readAt = (name: Name) => db!.prepare('SELECT read_at FROM conversations WHERE name = ?').get<{ read_at: number | null }>(name)!.read_at ?? 0;
    /** Ends a turn in `alpha` now, and returns when. */
    const finishTurn = () => {
      const atMs = Date.now();
      appendFileSync(transcript('alpha'), record('assistant', atMs, 'The files are kept for 30 days.'));
      return atMs;
    };

    await test.step('on the first start nothing is unread', async () => {
      for (const page of [one, two]) {
        await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
        // The steps below wait for the next read of the list, also when nothing changed.
        await pollStatusRoutes(page);
        await page.goto(`${dashboard!.baseUrl}/command-deck/__all-projects__`);
        for (const name of ['alpha', 'beta'] as const) await expect(row(page, name)).toBeVisible(SOON);
        await listResponse(page);
        await expect(page.getByTestId('unread-mark')).toHaveCount(0);
      }
    });

    await test.step('a running turn shows no mark, the finished one shows it in both browsers', async () => {
      await row(one, 'beta').click();
      await expect(one.locator('[data-conversation-panel]')).toBeVisible(SOON);
      appendFileSync(transcript('alpha'), record('user', Date.now(), 'How long do we keep the files?'));
      for (let poll = 0; poll < 2; poll++) await listResponse(two);
      for (const page of [one, two]) await expect(mark(page, 'alpha')).toHaveCount(0);

      finishTurn();
      for (const page of [one, two]) {
        await expect(mark(page, 'alpha')).toBeVisible(SOON);
        await expect(page.getByRole('treeitem', { name: /Unread.*Choose how long exported files are kept/ })).toBeVisible();
        await expect(mark(page, 'beta')).toHaveCount(0);
      }
      expect(writes('alpha')).toBe(0);
    });

    await test.step('the marked row in both looks and both modes', async () => {
      for (const look of ['broadsheet', 'ledger']) for (const dark of [false, true]) {
        await two.evaluate(({ look, dark }) => {
          document.documentElement.setAttribute('data-theme', look);
          document.documentElement.classList.toggle('dark', dark);
        }, { look, dark });
        await expect(mark(two, 'alpha')).toHaveCSS('width', '6px');
        await expect(row(two, 'alpha').getByTestId('conversation-title')).toHaveCSS('font-weight', look === 'broadsheet' ? '600' : '500');
        await two.getByTestId('left-column').screenshot({ path: testInfo.outputPath(`unread-${look}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' });
      }
    });

    await test.step('opening it in browser 1 clears it at once there and at the next poll in browser 2, with one write', async () => {
      await row(one, 'alpha').click();
      await expect(mark(one, 'alpha')).toHaveCount(0);
      await expect(mark(two, 'alpha')).toHaveCount(0, SOON);
      await listResponse(one);
      expect(writes('alpha')).toBe(1);
    });

    await test.step('turns that finish while it is open show no mark, and cost at most one write each', async () => {
      // A mark that shows only for a moment counts too.
      await one.evaluate(() => {
        const seen = window as unknown as { marksSeen: number };
        seen.marksSeen = 0;
        new MutationObserver(() => {
          if (document.querySelector('[data-conversation-name="alpha"] [data-testid="unread-mark"]')) seen.marksSeen += 1;
        }).observe(document.body, { childList: true, subtree: true });
      });
      for (let turn = 0; turn < 2; turn++) {
        const endedAt = finishTurn();
        await expect.poll(() => readAt('alpha') >= endedAt, SOON).toBe(true);
        await listResponse(one);
      }
      expect(await one.evaluate(() => (window as unknown as { marksSeen: number }).marksSeen)).toBe(0);
      expect(writes('alpha')).toBeLessThanOrEqual(3);
      await expect(mark(two, 'alpha')).toHaveCount(0, SOON);
    });

    await test.step('Mark as unread and Mark as read reach browser 2, and a reload keeps the state', async () => {
      await row(one, 'beta').click();
      const choose = async (label: string) => {
        await row(one, 'alpha').click({ button: 'right' });
        await one.getByRole('menu', { name: `Actions for ${TITLES.alpha}`, exact: true }).getByRole('menuitem', { name: label, exact: true }).click();
      };
      await choose('Mark as unread');
      await expect(mark(one, 'alpha')).toBeVisible();
      await expect(mark(two, 'alpha')).toBeVisible(SOON);
      await one.reload();
      await expect(mark(one, 'alpha')).toBeVisible(SOON);

      await choose('Mark as read');
      await expect(mark(one, 'alpha')).toHaveCount(0);
      await expect(mark(two, 'alpha')).toHaveCount(0, SOON);
      await one.reload();
      await expect(row(one, 'alpha')).toBeVisible(SOON);
      await listResponse(one);
      await expect(mark(one, 'alpha')).toHaveCount(0);
    });
  } finally {
    db?.close();
    await Promise.all(contexts.map((context) => context.close()));
    await dashboard?.stop({ keepHome: true });
  }
});
