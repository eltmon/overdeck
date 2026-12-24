// playwright-ci: exclude PAN-6621: geometry checks flaky on CI runners, being hardened
/** PAN-6600. Run npm run build first. The isolated dashboard serves dist. */
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { waitForDelayedBanner } from './fixtures/delayed-banner.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const screenshots = fileURLToPath(new URL('../../../../docs/screenshots/pan-6600/', import.meta.url));
const project = { key: 'overdeck', name: 'Overdeck', path: '/workspaces/overdeck' };
const conversations = Array.from({ length: 200 }, (_, index) => ({
  id: index + 1, name: `conversation-${index + 1}`, title: `Conversation ${index + 1}`,
  tmuxSession: `conv-${index + 1}`, status: 'ended', cwd: project.path, projectKey: project.key,
  issueId: null, createdAt: new Date(Date.UTC(2026, 11, 1, 12, -index)).toISOString(),
  endedAt: null, lastAttachedAt: null, sessionAlive: false,
}));
const issues = Array.from({ length: 40 }, (_, index) => ({
  issueId: `PAN-${index + 1}`, title: `Issue ${index + 1}`, projectName: project.name,
  branch: `feature/pan-${index + 1}`, status: 'running', stateLabel: 'Todo', agentStatus: null,
  hasPlanning: true, hasPrd: false, hasState: false, isShadow: false, resourceSources: ['workspace'],
  resourceDetails: {
    hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 0, tmuxSessionCount: 0,
    prs: [], hasXbrief: false, hasTasks: false, dockerContainerCount: 0,
  },
}));

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function openDeck(page: Page) {
  await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  // Late setup/search banners change the available list height during a drag.
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: issues }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}/command-deck/${project.name}`);
  await expect(page.getByTestId('conversation-scope-all')).toHaveText('All 200', { timeout: 30_000 });
  await expect(page.getByTestId('issues-section-count')).toHaveText('40');
  await expect(page.locator('[data-conversation-name="conversation-1"]')).toBeInViewport();
  await waitForDelayedBanner(page);
  await page.evaluate(() => document.fonts.ready);
}

async function drag(page: Page, divider: Locator, dy: number) {
  const before = await divider.getAttribute('aria-valuenow');
  for (let attempt = 0; attempt < 2; attempt++) {
    await divider.hover();
    const { x, y } = await divider.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.down();
    await page.mouse.move(x, y + dy, { steps: 6 });
    await page.mouse.up();
    try {
      await expect.poll(() => divider.getAttribute('aria-valuenow'), { timeout: 1_000 }).not.toBe(before);
      return;
    } catch {
      if (attempt === 1) throw new Error('Divider did not respond to the drag');
    }
  }
}

const height = (pane: Locator) => pane.evaluate((el) => el.getBoundingClientRect().height);

test('drag both dividers, open More and scroll the conversation list independently', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await openDeck(page);
    const column = page.getByTestId('left-column');
    const top = page.getByTestId('left-column-top');
    const pane = page.getByTestId('left-column-conversations');
    const topDivider = page.getByTestId('left-column-top-divider');
    const split = page.getByTestId('left-column-split-divider');
    const header = page.getByTestId('issues-section-toggle');
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    await pane.evaluate((el) => { el.scrollTop = 0; });
    await expect(page.getByTestId('conversation-scope-all')).toBeInViewport();
    await column.screenshot({ path: screenshots + 'default.png' });

    const initialTop = await height(top);
    await drag(page, topDivider, -100);
    const expectedTop = Math.max(40, Math.round(initialTop - 100));
    await expect.poll(async () => Math.abs(await height(top) - expectedTop)).toBeLessThanOrEqual(1);
    const lists = page.getByTestId('left-column-lists');
    await drag(page, split, 75);
    const savedShare = Number(await page.evaluate(() => localStorage.getItem('overdeck.ui.leftColumnListsSplit')));
    expect(Number.isInteger(savedShare)).toBe(true);
    expect(savedShare).toBeGreaterThan(60);
    expect(savedShare).toBeLessThanOrEqual(85);
    await expect.poll(async () => Math.abs(await height(pane) / await height(lists) * 100 - savedShare)).toBeLessThanOrEqual(2);
    await column.screenshot({ path: screenshots + 'resized.png' });

    await page.getByTestId('left-nav-more').click();
    const menu = page.getByTestId('left-nav-more-menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect.poll(() => menu.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.bottom - 1) === el;
    })).toBe(true);
    await column.screenshot({ path: screenshots + 'more.png' });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    const rows = pane.locator('[data-component="conversation-list-rows"] [data-index]');
    const last = pane.locator('[data-conversation-name="conversation-200"]');
    const lower = page.getByTestId('left-column-lower');
    await expect(last).toHaveCount(0);
    expect(await rows.count()).toBeLessThan(60);
    await expect(header).toBeInViewport();
    const headerOffset = await header.evaluate((el) => el.getBoundingClientRect().top)
      - await lower.evaluate((el) => el.getBoundingClientRect().top);
    await pane.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(last).toBeInViewport();
    expect(await rows.count()).toBeLessThan(60);
    await expect(header).toBeInViewport();
    const scrolledHeaderOffset = await header.evaluate((el) => el.getBoundingClientRect().top)
      - await lower.evaluate((el) => el.getBoundingClientRect().top);
    expect(Math.abs(scrolledHeaderOffset - headerOffset)).toBeLessThanOrEqual(2);

    await page.setViewportSize({ width: 1280, height: 600 });
    await expect(topDivider).toBeInViewport({ ratio: 1 });
    await expect(split).toBeInViewport({ ratio: 1 });
    await column.screenshot({ path: screenshots + 'short-window.png' });

    await split.dblclick();
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    await header.click();
    // 79.98% is not a clamp: saved splits use 15–85%; the default uses remaining space.
    await expect.poll(async () => {
      const total = await height(page.getByTestId('left-column-lists'));
      return total > 0 ? await height(pane) / total : 0;
    }).toBeGreaterThanOrEqual(0.78);
    await expect(header).toBeInViewport();
  } finally {
    await context.close();
  }
});

test('saved positions survive reload and only apply to visible dividers', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await openDeck(page);
    const top = page.getByTestId('left-column-top-divider');
    const split = page.getByTestId('left-column-split-divider');
    const lists = page.getByTestId('left-column-lists');
    const pane = page.getByTestId('left-column-conversations');
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    const initialTop = await height(page.getByTestId('left-column-top'));
    await drag(page, top, -80);
    const expectedTop = Math.max(40, Math.round(initialTop - 80));
    await expect.poll(async () => Math.abs(await height(page.getByTestId('left-column-top')) - expectedTop)).toBeLessThanOrEqual(1);
    const listsHeight = await height(lists);
    const initialShare = await height(pane) / listsHeight * 100;
    await drag(page, split, -0.2 * listsHeight);
    const expectedSplit = Math.max(15, Math.min(85, Math.round(initialShare - 20)));
    await expect.poll(async () => Math.abs(Number(await split.getAttribute('aria-valuenow')) - expectedSplit)).toBeLessThanOrEqual(3);
    const savedSplit = await split.getAttribute('aria-valuenow');
    const savedTop = String(Math.ceil(await height(page.getByTestId('left-column-top'))));
    await page.reload();
    await expect(split).toHaveAttribute('aria-valuenow', savedSplit!);
    await expect(top).toHaveAttribute('aria-valuenow', savedTop);
    await page.getByTestId('conversation-deck-scope-all').click();
    await expect(split).toHaveCount(0);
    await expect(top).toBeInViewport();
    await expect.poll(() => height(pane)).toBe(await height(lists));
    await page.getByTestId('conversation-deck-scope-project').click();
    await expect(split).toHaveAttribute('aria-valuenow', savedSplit!);
    await split.press('ArrowDown');
    await expect.poll(async () => Math.abs(Number(await split.getAttribute('aria-valuenow')) - (Number(savedSplit) + 5))).toBeLessThanOrEqual(1);
    await split.dblclick();
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    await expect(top).toHaveAttribute('aria-valuenow', savedTop);
  } finally {
    await context.close();
  }
});
