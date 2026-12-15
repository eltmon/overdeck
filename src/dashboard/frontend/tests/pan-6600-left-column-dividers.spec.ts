/** PAN-6600. Run npm run build first. The isolated dashboard serves dist. */
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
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
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/issues/resource-allocated', (route) => route.fulfill({ json: issues }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}/command-deck/${project.name}`);
  // Host notices and the deliberately disconnected RPC banner can resize the lists mid-drag.
  await page.addStyleTag({ content: `
    [data-component="system-notices-row"], [data-component="degraded-mode-banner"] { display: none; }
  ` });
  await expect(page.getByTestId('conversation-scope-all')).toHaveText('All 200', { timeout: 30_000 });
  await expect(page.getByTestId('issues-section-count')).toHaveText('40');
  await expect(page.getByTitle('conversation-1', { exact: true })).toBeInViewport();
  await page.evaluate(() => document.fonts.ready);
}

async function drag(page: Page, divider: Locator, dy: number) {
  const { x, y } = await divider.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 6 });
  await page.mouse.up();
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
    await expect.poll(() => height(top)).toBeCloseTo(initialTop - 100, 0);
    const initialPane = await height(pane);
    await drag(page, split, 75);
    await expect.poll(() => height(pane)).toBeGreaterThan(initialPane + 65);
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
    const last = pane.getByTitle('conversation-200', { exact: true });
    await expect(last).toHaveCount(0);
    expect(await rows.count()).toBeLessThan(60);
    await expect(header).toBeInViewport();
    const headerTop = await header.evaluate((el) => el.getBoundingClientRect().top);
    await pane.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(last).toBeInViewport();
    expect(await rows.count()).toBeLessThan(60);
    await expect(header).toBeInViewport();
    expect(await header.evaluate((el) => el.getBoundingClientRect().top)).toBe(headerTop);

    await page.setViewportSize({ width: 1280, height: 600 });
    await expect(topDivider).toBeInViewport({ ratio: 1 });
    await expect(split).toBeInViewport({ ratio: 1 });
    await column.screenshot({ path: screenshots + 'short-window.png' });

    await split.dblclick();
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    const beforeCollapse = await height(pane);
    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => height(pane)).toBeGreaterThan(beforeCollapse);
    // The collapsed section keeps its natural height, rounded up to a whole pixel.
    const lists = page.getByTestId('left-column-lists');
    const lowerContent = page.getByTestId('left-column-lower').locator(':scope > div');
    const reserved = Math.ceil(await height(lowerContent));
    await expect.poll(async () => (await height(lists)) - (await height(pane))).toBeCloseTo(reserved, 0);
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
    await drag(page, top, -80);
    await drag(page, split, -0.2 * await height(lists));
    await expect(split).toHaveAttribute('aria-valuenow', '40');
    const savedTop = String(Math.ceil(await height(page.getByTestId('left-column-top'))));
    await page.reload();
    await expect(split).toHaveAttribute('aria-valuenow', '40');
    await expect(top).toHaveAttribute('aria-valuenow', savedTop);
    await page.getByTestId('conversation-deck-scope-all').click();
    await expect(split).toHaveCount(0);
    await expect(top).toBeInViewport();
    await expect.poll(() => height(pane)).toBe(await height(lists));
    await page.getByTestId('conversation-deck-scope-project').click();
    await expect(split).toHaveAttribute('aria-valuenow', '40');
    await split.press('ArrowDown');
    await expect(split).toHaveAttribute('aria-valuenow', '45');
    await split.dblclick();
    await expect(split).toHaveAttribute('aria-valuenow', '60');
    await expect(top).toHaveAttribute('aria-valuenow', savedTop);
  } finally {
    await context.close();
  }
});
