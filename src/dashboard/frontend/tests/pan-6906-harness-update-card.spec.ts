/**
 * PAN-6906 WI-9 — a long failed-update address or command must wrap inside
 * the Needs-you card and the Settings → Coding Agents list, never overflow
 * them. Runs against an isolated dashboard (its own temp OVERDECK_HOME and
 * port, no Deacon — see fixtures/isolated-dashboard.ts); only
 * `/api/harness-auto-update` is faked, every other request reaches the real
 * (empty) server. `npm run build` first — the fixture serves the built
 * frontend from `dist`.
 */
import { expect, test, type Page } from '@playwright/test';
import type { HarnessAutoUpdateFailure, HarnessAutoUpdateSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.setTimeout(120_000);

/** `length` letters and digits, no `/`, `?` or `-`: a browser may break a line at one. */
function alnumRun(length: number, offset: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length }, (_, i) => alphabet[(i + offset) % alphabet.length]!).join('');
}

const ADDRESS_RUN = alnumRun(240, 0);
const COMMAND_RUN = alnumRun(200, 7);

/** Operator-actionable (D-2), so it shows in both `failures` (Needs you) and `failedUpdates` (Settings). */
const FAILURE: HarnessAutoUpdateFailure = {
  binary: 'codex',
  label: 'Codex CLI',
  error: `Error: directory /home/user/.local/bin is not fully accessible: ${ADDRESS_RUN}`,
  cause: 'operator',
  blocksModel: null,
  command: `/home/user/.local/bin/${COMMAND_RUN}/codex update`,
  failedAt: '2026-12-19T12:01:00.000Z',
};

const SNAPSHOT: HarnessAutoUpdateSnapshot = {
  enabled: true,
  running: false,
  lastRunAt: '2026-12-19T12:02:00.000Z',
  nextRunAt: '2026-12-19T13:02:00.000Z',
  failures: [FAILURE],
  failedUpdates: [FAILURE],
};

async function installHarnessAutoUpdateFixture(page: Page): Promise<void> {
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\//, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/harness-auto-update', (route) => route.fulfill({ json: SNAPSHOT }));
}

/**
 * Text ranges (not element boxes — a paragraph's box keeps its width when its
 * text overflows) whose right edge passes `containerSelector`'s right edge,
 * plus a flag entry when the container itself scrolls horizontally.
 */
async function overflowingTextRanges(page: Page, containerSelector: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const container = document.querySelector(selector);
    if (!container) return [`container not found: ${selector}`];
    const offenders: string[] = [];
    if (container.scrollWidth > container.clientWidth) offenders.push('container scrolls horizontally');
    const edge = container.getBoundingClientRect().right;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      if (!text.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.right > edge + 1) offenders.push(text.slice(0, 60));
    }
    return offenders;
  }, containerSelector);
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

// At desktop width the right-column drawer shows the same decisions as the feed tab, so the
// card renders twice; scope to the feed tab, present at both widths (activity-feed.spec.ts).
const CARD_IN_FEED_TAB = '[data-testid="activity-feed-tab"] [data-testid="harness-update-card"]';

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
  test(`the Needs-you card wraps a long address and command at ${viewport.width}x${viewport.height}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport });
    try {
      const page = await context.newPage();
      await installHarnessAutoUpdateFixture(page);
      await page.goto(`${dashboard.baseUrl}/activity?view=feed`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(CARD_IN_FEED_TAB)).toBeVisible({ timeout: 60_000 });

      expect(await overflowingTextRanges(page, CARD_IN_FEED_TAB)).toEqual([]);

      // Negative control: forcing normal wrapping must make the same measurement report overflow.
      await page.addStyleTag({ content: `${CARD_IN_FEED_TAB} * { overflow-wrap: normal !important; }` });
      expect(await overflowingTextRanges(page, CARD_IN_FEED_TAB)).not.toEqual([]);
    } finally {
      await closeContextQuietly(context);
    }
  });
}

test('the Settings failed-updates list wraps a long address and command at 1440x900', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await installHarnessAutoUpdateFixture(page);
    await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    const list = page.getByTestId('harness-update-failures');
    // PAN-7016: wait for the cold Settings load first; toBeVisible does not need it in the viewport.
    await expect(list).toBeVisible({ timeout: 60_000 });
    await list.scrollIntoViewIfNeeded();

    expect(await overflowingTextRanges(page, '[data-testid="harness-update-failures"]')).toEqual([]);
  } finally {
    await closeContextQuietly(context);
  }
});
