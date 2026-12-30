/**
 * PAN-7452: a merged issue says when it closes, or what holds it, in the project
 * tree and in the header of its page. Saves the pictures in docs/screenshots/pan-7452/.
 *
 * Only the deacon knows an issue's outlook, and the isolated dashboard has none, so
 * the five states are seeded through the snapshot cache and `/ws/rpc` is closed, as
 * in pan-6349-ship-row-words.spec.ts. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7452');
const PROJECT = 'overdeck';
const NOW = '2026-12-26T17:00:00.000Z';

const HELD = {
  status: 'held',
  reason: 'a branch still has unmerged commits',
  details: 'The pushed branch feature/pan-99704 has commits that are not merged. The issue closes by itself after a pull request that says "Closes #99704" merges and nothing else of it is open. If it is finished already, run `pan close PAN-99704`.',
  needsYou: true,
};
const ROWS = [
  { id: 'PAN-99701', title: 'Show the newest release first', closeOut: undefined, words: 'Merged' },
  { id: 'PAN-99702', title: 'Keep the draft when a send fails', closeOut: { status: 'not-live' }, words: 'Merged, waits for a restart' },
  { id: 'PAN-99703', title: 'Sort the backlog by rank', closeOut: { status: 'scheduled', closesAt: '2026-12-26T17:44:00.000Z' }, words: 'Merged, closes by itself in 44 min' },
  { id: 'PAN-99704', title: 'Read the settings only once', closeOut: HELD, words: 'Merged, not closed: a branch still has unmerged commits' },
  { id: 'PAN-99705', title: 'Name the machine in the title', closeOut: { status: 'manual', details: 'Automatic close-out works only for GitHub issues.' }, words: 'Merged, close it yourself' },
];

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function open(page: Page, theme: 'light' | 'dark', route: string): Promise<void> {
  await page.clock.setFixedTime(new Date(NOW));
  const snapshot = {
    sequence: 1, timestamp: NOW, specialists: [], backendPanes: [], agents: [],
    issues: ROWS.map(({ id, title }) => ({
      id, identifier: id, title, labels: ['verifying-on-main'], priority: 2, state: 'in_review', status: 'In Review', source: 'github',
      url: `https://github.test/issues/${id.slice(4)}`, createdAt: NOW, updatedAt: NOW,
    })),
    derivedIssueStates: ROWS.map(({ id, closeOut }) => ({ issueId: id, state: 'merged', ...(closeOut ? { closeOut } : {}) })),
  };
  await page.addInitScript(({ cache, theme: chosen }) => {
    localStorage.setItem('overdeck.ui.theme', chosen);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1'); // Its hint covers the rows.
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
  }, { cache: { data: snapshot, timestamp: NOW, issuesStripped: false }, theme });
  await openOnIssues(page, [PROJECT], { mergedOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{
    key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'],
  }] }));
  await page.route('**/api/issues/resource-allocated*', (r) => r.fulfill({ json: ROWS.map(({ id, title }) => ({
    issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'Merged — Close-Out Pending', state: 'merged',
    agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
  })) }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (r) => r.fulfill({ json: [] }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
}

for (const theme of ['light', 'dark'] as const) {
  test(`the project tree says what happens next to each merged issue (${theme})`, async ({ page }) => {
    await open(page, theme, `/command-deck/${PROJECT}`);
    for (const { id, words, closeOut } of ROWS) {
      const line = page.locator(`[data-component="feature-item"][data-issue-id="${id}"]`).getByTestId('issue-state-words');
      await expect(line).toHaveText(words, { timeout: 30_000 });
      const part = line.locator('span').first();
      if (closeOut === HELD) await expect(part).toHaveClass(/text-state-needs-you/);
      else await expect(part).not.toHaveClass(/text-state-needs-you/);
      // Long words may be cut (PAN-7616); the whole text is the hover text or follows from it, and nothing lies over the line.
      await expect(part).toHaveAttribute('title', /./);
      expect(await line.evaluate((el) => {
        const box = el.getBoundingClientRect();
        for (const y of [box.top + 4, box.bottom - 4]) {
          if (!el.contains(document.elementFromPoint(box.left + 8, y)) || !el.contains(document.elementFromPoint(box.right - 8, y))) return false;
        }
        for (let up = el.parentElement; up; up = up.parentElement) {
          const outer = up.getBoundingClientRect();
          if (getComputedStyle(up).overflowX !== 'visible' && (box.left < outer.left - 1 || box.right > outer.right + 1)) return false;
        }
        return true;
      })).toBe(true);
    }
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${PICTURES}/tree-${theme}.png` });
  });

  test(`the issue page says what holds the issue (${theme})`, async ({ page }) => {
    await open(page, theme, `/command-deck/${PROJECT}/PAN-99704?tab=overview`);
    const headline = page.getByTestId('status-narrative').first();
    // The badge has the words of the lists, the headline says it short (PAN-8028).
    await expect(headline).toHaveText('Merged', { timeout: 30_000 });
    await expect(page.getByTestId('drawer-state-badge').first()).toContainText('Merged, not closed: a branch still has unmerged commits');
    await expect(headline).toHaveClass(/text-state-needs-you/);
    await expect(headline).toHaveAttribute('title', `${HELD.details} Overdeck looks again by itself.`);
    await expect(page.getByTestId('status-narrative-next').first()).toHaveText(`${HELD.details} Overdeck looks again by itself.`);
    // A person has to act, so the header keeps its button.
    await expect(page.getByTestId('issue-action-closeOut').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${PICTURES}/header-${theme}.png` });
  });
}
