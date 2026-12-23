/**
 * PAN-6981: the Backlog List view's "Newest issue first" sort and its unranked
 * rows, in a real browser, at 1440x900 in light and dark.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser context.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Browser } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';

const SCREENSHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../test-results');

test.setTimeout(120_000);

const PIPELINE_STATE = {
  ready: false, planned: false, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: false, objection: false, epic: false, gate: 'auto' as const,
};

function rankedNode(issueId: string, rank: number) {
  return {
    issueId, title: `Ranked issue ${issueId}`, rank, size: 'M', importance: 'medium', score: 50,
    condition: 'ok', dependsOn: [], why: `Rank ${rank} rationale.`, gate: 'auto', planning: 'planned',
    isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: PIPELINE_STATE,
  };
}

function unrankedIssue(issueId: string) {
  return {
    issueId, title: `Unranked issue ${issueId}`, isEpic: false, inPipeline: false,
    hasPrd: false, ready: false, state: PIPELINE_STATE,
  };
}

const SEQUENCE_RESPONSE = {
  nodes: [rankedNode('PAN-6900', 1), rankedNode('PAN-6905', 2), rankedNode('PAN-6908', 3)],
  edges: [],
  unranked: [unrankedIssue('PAN-6980'), unrankedIssue('PAN-6950')],
  projectKey: 'overdeck',
  autoPickupBacklog: false,
};

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOTS, { recursive: true });
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

async function openBacklog(browser: Browser, scheme: 'light' | 'dark') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript((theme) => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', theme);
  }, scheme);
  await page.route('**/api/backlog/sequence', (route) => route.fulfill({ json: SEQUENCE_RESPONSE }));
  await page.route('**/api/backlog/sequencer-status', (route) => route.fulfill({
    json: { running: false, total: 0, processed: 0, startedAt: null },
  }));
  await page.route('**/api/orders', (route) => route.fulfill({ json: { books: [] } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/backlog`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('backlog-sort-select')).toBeVisible({ timeout: 30_000 });
  return { context, page };
}

test.describe('PAN-6981 Backlog sort', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`Newest issue first puts the newest unranked issue on top, in ${scheme}`, async ({ browser }) => {
      const { context, page } = await openBacklog(browser, scheme);

      await page.getByTestId('backlog-sort-select').selectOption('newest');
      const firstRow = page.locator('tr[data-issue-id]').first();
      await expect(firstRow).toHaveAttribute('data-issue-id', 'PAN-6980');
      await expect(firstRow).toContainText('Not ranked yet');

      await page.screenshot({ path: path.join(SCREENSHOTS, `pan-6981-backlog-newest-${scheme}.png`), animations: 'disabled' });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backlog-sort-select')).toHaveValue('newest', { timeout: 30_000 });
      await expect(page.locator('tr[data-issue-id]').first()).toHaveAttribute('data-issue-id', 'PAN-6980');

      await closeContextQuietly(context);
    });
  }
});
