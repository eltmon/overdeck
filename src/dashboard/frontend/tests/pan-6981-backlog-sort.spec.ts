/**
 * PAN-6981: the Backlog page's Sort menu and its unranked rows, in a real
 * browser: "Newest issue first" at 1440x900 in light and dark, and every order
 * of the menu at 1440x900 and on a phone (PAN-6396).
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

function rankedNode(issueId: string, rank: number, title: string, size: string, score: number) {
  return {
    issueId, title, rank, size, importance: 'medium', score,
    condition: 'ok', dependsOn: [], why: `Rank ${rank} rationale.`, gate: 'auto', planning: 'planned',
    isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: PIPELINE_STATE,
  };
}

function unrankedIssue(issueId: string, title: string) {
  return {
    issueId, title, isEpic: false, inPipeline: false,
    hasPrd: false, ready: false, state: PIPELINE_STATE,
  };
}

const SEQUENCE_RESPONSE = {
  nodes: [
    rankedNode('PAN-6900', 1, 'Delta', 'L', 40),
    rankedNode('PAN-6905', 2, 'Alpha', 'S', 90),
    rankedNode('PAN-6908', 3, 'Charlie', 'M', 70),
  ],
  edges: [],
  unranked: [unrankedIssue('PAN-6980', 'Bravo'), unrankedIssue('PAN-6950', 'Echo')],
  project: 'overdeck',
  autoPickupBacklog: false,
};

/** Every order of the menu. An issue without a rank has no size and no score, so it comes last there, newest first. */
const ORDERS: ReadonlyArray<[value: string, label: string, issues: number[]]> = [
  ['newest', 'Newest issue first', [6980, 6950, 6908, 6905, 6900]],
  ['oldest', 'Oldest issue first', [6900, 6905, 6908, 6950, 6980]],
  ['title', 'Title', [6905, 6980, 6908, 6900, 6950]],
  ['size', 'Size', [6905, 6908, 6900, 6980, 6950]],
  ['score', 'Score', [6905, 6908, 6900, 6980, 6950]],
  ['pickup', 'Pickup order', [6900, 6905, 6908, 6980, 6950]],
];

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOTS, { recursive: true });
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

async function openBacklog(browser: Browser, scheme: 'light' | 'dark', viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.addInitScript((theme) => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', theme);
  }, scheme);
  await page.route('**/api/backlog/sequence', (route) => route.fulfill({ json: SEQUENCE_RESPONSE }));
  await page.route('**/api/backlog/sequencer-status', (route) => route.fulfill({
    json: { running: false, total: 0, processed: 0, startedAt: null },
  }));
  await page.route('**/api/orders*', (route) => route.fulfill({ json: { books: [] } }));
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
      await expect(page.getByTestId('backlog-row').first()).toHaveAttribute('data-issue-id', 'PAN-6980');
      await expect(page.getByLabel('Show', { exact: true })).toContainText('Not ranked yet (2)');

      await page.screenshot({ path: path.join(SCREENSHOTS, `pan-6981-backlog-newest-${scheme}.png`), animations: 'disabled' });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backlog-sort-select')).toHaveValue('newest', { timeout: 30_000 });
      await expect(page.getByTestId('backlog-row').first()).toHaveAttribute('data-issue-id', 'PAN-6980');

      await closeContextQuietly(context);
    });
  }

  for (const [screen, viewport] of [['a desktop', { width: 1440, height: 900 }], ['a phone', { width: 390, height: 844 }]] as const) {
    test(`the menu offers every order on ${screen}`, async ({ browser }) => {
      const { context, page } = await openBacklog(browser, 'light', viewport);
      const menu = page.getByTestId('backlog-sort-select');
      await expect(menu).toBeInViewport();
      for (const [value, label, issues] of ORDERS) {
        await menu.selectOption(value);
        await expect(menu.locator('option:checked')).toHaveText(label);
        const ids = issues.map((number) => `PAN-${number}`);
        await expect.poll(() => page.getByTestId('backlog-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-issue-id')))).toEqual(ids);
      }
      await closeContextQuietly(context);
    });
  }
});
