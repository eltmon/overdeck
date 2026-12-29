/**
 * The Usage page's Budget reservations section (PAN-7866 AC reservation-views.ac4).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) with a fresh browser context per test.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * `GET /api/budgets/holds?reservations=1` is answered by the test; the rest is the server's.
 *
 * Set PAN_7866_SCREENSHOTS=<dir> to save one PNG per theme.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SCREENSHOT_DIR = process.env.PAN_7866_SCREENSHOTS;
const AT = '2026-12-14T12:00:00.000Z';
const ROW = {
  id: 'l1', agentId: 'agent-demo-1-worker-1', issueId: 'DEMO-1', role: 'worker', estimateUsd: 5, recordedUsd: 1.2, heldUsd: 3.8,
  status: 'open', settleReason: null, agentState: 'running', checkpoint: 'not-due', checkpointAt: null, deadlineAt: null, reservedAt: AT, settledAt: null,
};
const RESERVATIONS = [
  ROW,
  { ...ROW, id: 'l2', agentId: 'agent-demo-1-worker-2', checkpoint: 'requested', checkpointAt: AT, deadlineAt: AT },
  { ...ROW, id: 'l3', agentId: 'agent-demo-1-review-requirements', role: 'review', agentState: 'stopped', status: 'settled', settleReason: 'reported', recordedUsd: 2.75, heldUsd: 0, settledAt: AT },
];

let dashboard: IsolatedDashboard;
let scratch: string;

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-7866-'));
  dashboard = await startIsolatedDashboard({ env: { HOME: scratch } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function openUsage(page: Page, scheme: 'light' | 'dark', answer: { status?: number; json: unknown }): Promise<void> {
  await page.addInitScript((mode) => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', mode);
  }, scheme);
  await page.route('**/api/budgets/holds?reservations=1', (route) => route.fulfill(answer));
  await page.goto(`${dashboard.baseUrl}/usage?metric=cost`);
  await expect(page.getByTestId('usage-machines')).toBeVisible({ timeout: 30_000 });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`shows running, stopped and checkpoint-requested agents in the ${scheme} theme`, async ({ page }) => {
    await openUsage(page, scheme, { json: { holds: [], reservations: RESERVATIONS } });
    await expect(page.locator('html')).toHaveClass(scheme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

    const section = page.getByTestId('usage-budget-reservations');
    await expect(section.getByRole('heading', { name: 'Budget reservations' })).toBeVisible();
    const running = section.getByTestId('budget-reservation-l1');
    for (const cell of ['agent-demo-1-worker-1', 'Running', '$5.00', '$1.20']) await expect(running.getByText(cell, { exact: true })).toBeVisible();
    await expect(section.getByTestId('budget-reservation-l2').getByText(/^Checkpoint requested/)).toBeVisible();
    const settled = section.getByTestId('budget-reservation-l3');
    for (const cell of ['Stopped', 'Settled: reported', '$2.75']) await expect(settled.getByText(cell, { exact: true })).toBeVisible();
    // Above Machines, and inside the page.
    const [box, machines] = [await section.boundingBox(), await page.getByTestId('usage-machines').boundingBox()];
    expect(box!.y + box!.height).toBeLessThanOrEqual(machines!.y);
    expect(await section.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

    if (SCREENSHOT_DIR) {
      mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await section.screenshot({ path: path.join(SCREENSHOT_DIR, `reservations-${scheme}.png`) });
    }
  });
}

for (const [when, answer] of [
  ['there are no reservations', { json: { holds: [], reservations: [] } }],
  ['the read is refused', { status: 403, json: { error: 'Budget holds can only be resumed by the operator' } }],
] as const) {
  test(`is absent when ${when}`, async ({ page }) => {
    const read = page.waitForResponse('**/api/budgets/holds?reservations=1');
    await openUsage(page, 'light', answer);
    await read;
    await expect(page.getByTestId('usage-budget-reservations')).toHaveCount(0);
  });
}
