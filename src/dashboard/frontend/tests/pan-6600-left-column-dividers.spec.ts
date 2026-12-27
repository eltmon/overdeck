// playwright-ci: exclude PAN-6621: geometry checks flaky on CI runners, being hardened
/**
 * PAN-6600: the line between the two lists, shown at once since PAN-7480 (the navigation's own line is gone).
 * Run npm run build first. The isolated dashboard serves dist.
 */
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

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
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    if (localStorage.getItem('overdeck.ui.leftLists') === null) localStorage.setItem('overdeck.ui.leftLists', '{"layout":"both"}');
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  // Late setup/search banners change the available list height during a drag.
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: issues }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}/command-deck/${project.name}`);
  await expect(page.getByTestId('left-list-count-conversations')).toHaveText('200', { timeout: 30_000 });
  await expect(page.getByTestId('left-list-count-issues')).toHaveText('40');
  await expect(page.locator('[data-conversation-name="conversation-1"]')).toBeInViewport();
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

test('drag the line, open More and scroll the conversation list independently', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await openDeck(page);
    const column = page.getByTestId('left-column');
    const part = page.getByTestId('left-list-conversations');
    const pane = page.getByTestId('left-column-conversations');
    const split = page.getByTestId('left-column-split-divider');
    const heading = page.getByTestId('left-list-heading-issues');
    await expect(split).toHaveAttribute('aria-valuenow', '50');
    await column.screenshot({ path: screenshots + 'default.png' });

    const lists = page.getByTestId('left-column-panes');
    await drag(page, split, 75);
    const savedShare = Number(await page.evaluate(() => localStorage.getItem('overdeck.ui.leftColumnListsSplit')));
    expect(savedShare).toBeGreaterThan(50);
    expect(savedShare).toBeLessThanOrEqual(85);
    await expect.poll(async () => Math.abs(await height(part) / await height(lists) * 100 - savedShare)).toBeLessThanOrEqual(2);
    await column.screenshot({ path: screenshots + 'resized.png' });

    await page.getByTestId('left-nav-more').click();
    const menu = page.getByTestId('left-nav-more-menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    await column.screenshot({ path: screenshots + 'more.png' });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    const rows = pane.locator('[data-component="conversation-list-rows"] [data-index]');
    const last = pane.locator('[data-conversation-name="conversation-200"]');
    await expect(last).toHaveCount(0);
    expect(await rows.count()).toBeLessThan(60);
    const headingTop = () => heading.evaluate((el) => el.getBoundingClientRect().top);
    const before = await headingTop();
    await pane.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(last).toBeInViewport();
    expect(await rows.count()).toBeLessThan(60);
    expect(Math.abs(await headingTop() - before)).toBeLessThanOrEqual(2);

    await page.setViewportSize({ width: 1280, height: 600 });
    await expect(split).toBeInViewport({ ratio: 1 });
    await column.screenshot({ path: screenshots + 'short-window.png' });
    await split.dblclick();
    await expect(split).toHaveAttribute('aria-valuenow', '50');
  } finally {
    await context.close();
  }
});

test('the saved split survives a reload and holds in All projects too', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await openDeck(page);
    const split = page.getByTestId('left-column-split-divider');
    await drag(page, split, -100);
    const savedSplit = await split.getAttribute('aria-valuenow');
    expect(Number(savedSplit)).toBeLessThan(45);
    await page.reload();
    await expect(split).toHaveAttribute('aria-valuenow', savedSplit!);
    await page.getByTestId('conversations-filter').click();
    await page.getByTestId('conversation-deck-scope-all').click();
    await expect(split).toHaveAttribute('aria-valuenow', savedSplit!);
    await split.press('ArrowDown');
    await expect.poll(async () => Math.abs(Number(await split.getAttribute('aria-valuenow')) - (Number(savedSplit) + 5))).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
});
