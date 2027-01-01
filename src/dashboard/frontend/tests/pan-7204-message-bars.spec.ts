/**
 * The message bars at the left edge of a conversation (PAN-7204), in a real browser.
 *
 * Runs against an isolated dashboard with routed answers; `npm run build` first.
 * To save the screenshots:
 *
 *   cd src/dashboard/frontend && MESSAGE_BARS_SCREENSHOT_DIR=<dir> \\
 *     npx playwright test tests/pan-7204-message-bars.spec.ts -g screenshot
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { answer, ask, CONVERSATION_ID, routeConversation, type Message } from './fixtures/message-bars.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(90_000);
test.use({ viewport: { width: 1440, height: 900 } });

const SCREENSHOT_DIR = process.env.MESSAGE_BARS_SCREENSHOT_DIR;
let dashboard: IsolatedDashboard;

test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
// The bars need 848 px. Beside the Activity feed at 1440 px that is a left side of 264 px with its menu (PAN-7480).
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('overdeck.ui.leftColumnWidth', '212'));
  // The strip "Setup changed" would arrive after the bars and move them away from the pointer.
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const LONG_ANSWER = 'The redirect loop comes from the session cookie: it expires while the page still holds the old token. '.repeat(6);

/** A handoff, the operator, two agents, a timer and a compaction. */
const mixed = (): Message[] => [
  ask(1, 'handoff', 'Read the brief and continue the login work'),
  answer(2, LONG_ANSWER),
  ask(3, 'typed', 'Fix the login redirect loop first'),
  answer(4, 'The loop is fixed. The cookie is now renewed before the redirect.'),
  ask(5, 'agent', 'Two findings: the test does not cover an expired token', 'Review'),
  answer(6, LONG_ANSWER),
  ask(7, 'system', '[Deacon] Checking in'),
  answer(8, LONG_ANSWER),
  ask(9, 'agent', 'Main is green again'),
  answer(10, LONG_ANSWER),
  ask(11, 'typed', 'Now open the pull request'),
  answer(12, LONG_ANSWER),
];

/** Every tenth message is typed, and the rest are answers. */
const long = (count: number): Message[] =>
  Array.from({ length: count }, (_, i) => (i % 10 === 0 ? ask(i, 'typed', `Question ${i}`) : answer(i, `Answer ${i}. ${LONG_ANSWER}`)));

const column = (page: Page) => page.getByRole('navigation', { name: 'Messages in this conversation' });
const bars = (page: Page) => column(page).locator('[data-bar]');
const names = (page: Page) => bars(page).evaluateAll((all) => all.map((bar) => bar.getAttribute('aria-label')));
const rowIsOnScreen = (page: Page, id: string) => expect(page.locator(`[data-message-id="${id}"]`)).toBeInViewport({ timeout: 15_000 });

async function open(page: Page): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-search-row-id]').first()).toBeVisible({ timeout: 30_000 });
}

test('a mixed conversation has a bar for each message but the timer, and one for the compaction', async ({ page }) => {
  await routeConversation(page, mixed(), [{ id: 'c1', after: 10 }]);
  await open(page);
  await expect(bars(page)).toHaveCount(6);
  expect(await names(page)).toEqual([
    'Jump to handoff: Read the brief and continue the login work',
    'Jump to message: Fix the login redirect loop first',
    'Jump to message from Review: Two findings: the test does not cover an expired token',
    'Jump to message from another agent: Main is green again',
    'Jump to compaction',
    'Jump to message: Now open the pull request',
  ]);
  const widths = await bars(page).evaluateAll((all) => all.map((bar) => bar.firstElementChild!.getBoundingClientRect().width));
  expect(widths).toEqual([6, 16, 10, 10, 6, 16]);

  await column(page).getByRole('button', { name: 'Jump to message from Review' }).hover();
  const preview = page.getByRole('tooltip');
  await expect(preview).toContainText('From Review');
  await expect(preview).toContainText('Two findings');
  await expect(preview).toContainText('The redirect loop comes from');
});

test('a worker agent has a bar for each message of another agent', async ({ page }) => {
  await routeConversation(page, [1, 3, 5, 7].flatMap((i) => [ask(i, 'agent', `Task ${i}`, 'Lead the epic'), answer(i + 1, LONG_ANSWER)]));
  await open(page);
  await expect(bars(page)).toHaveCount(4);
  await column(page).hover();
  await column(page).getByRole('button', { name: 'Previous message' }).click();
  await expect(column(page).locator('[aria-current]')).toHaveCount(1);
});

test('a click and the keyboard jump, and the focus stays where it was', async ({ page }) => {
  await routeConversation(page, mixed());
  await open(page);
  const first = column(page).getByRole('button', { name: 'Jump to handoff' });
  await first.click();
  await rowIsOnScreen(page, 'm1');
  await expect(first).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await rowIsOnScreen(page, 'm11');

  const box = page.locator('[contenteditable="true"]').first();
  await box.click();
  await page.keyboard.press('Control+Alt+k');
  await rowIsOnScreen(page, 'm3');
  await expect(box).toBeFocused();
});

test('a jump to a part that is not loaded says that it loads, and lands', async ({ page }) => {
  const routed = await routeConversation(page, long(400));
  await open(page);
  await expect(bars(page)).toHaveCount(40);
  const release = routed.holdPages();
  const bar = column(page).getByRole('button', { name: 'Jump to message: Question 20', exact: true });
  await bar.click();
  await expect(page.getByRole('tooltip')).toContainText('Loading earlier messages…');
  release();
  await rowIsOnScreen(page, 'm20');
  expect(routed.pageRequests.filter((search) => search.includes('jump=1'))).toHaveLength(1);
});

test('a bookmark added while the conversation is open gets its bar', async ({ page }) => {
  await routeConversation(page, mixed());
  await open(page);
  await expect(bars(page)).toHaveCount(5);
  await page.keyboard.press('Control+Alt+b');
  await expect(column(page).locator('[data-bookmarked]')).toHaveCount(1);
  await expect(column(page).locator('[data-bookmarked]')).toHaveAttribute('aria-label', /^Jump to bookmark: The redirect loop/);
});

test('new messages move no text and ask for no outline', async ({ page }) => {
  const routed = await routeConversation(page, long(200));
  await open(page);
  await expect(bars(page)).toHaveCount(20);
  const left = () => page.locator('[class*="messagesTimelineInner"]').first().evaluate((el) => el.getBoundingClientRect().left);
  const before = await left();
  for (let i = 200; i < 220; i++) routed.append(ask(i, 'typed', `New ${i}`));
  await expect(bars(page)).toHaveCount(40);
  expect(await left()).toBe(before);
  expect(routed.outlineRequests).toEqual(['']);
});

test('a narrow timeline has no column, and the shortcut still works', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await routeConversation(page, mixed());
  await open(page);
  await expect(column(page)).toHaveCount(0);
  // The last typed message is on screen already, so the previous one is the first.
  await page.keyboard.press('Control+Alt+k');
  await rowIsOnScreen(page, 'm3');
});

for (const theme of ['broadsheet', 'ledger'] as const) {
  for (const mode of ['light', 'dark'] as const) {
    test(`screenshot ${theme} ${mode}`, async ({ page }) => {
      await page.addInitScript(([language, colors]) => {
        localStorage.setItem('overdeck.ui.designLanguage', language!);
        localStorage.setItem('overdeck.ui.theme', colors!);
      }, [theme, mode]);
      await page.route('**/api/settings', async (route) => {
        const fetched = await fetchForRoute(route, (response) => response.json() as Promise<Record<string, object>>);
        if (fetched) await route.fulfill({ response: fetched.response, json: { ...fetched.body, ui: { ...fetched.body['ui'], theme } } });
      });
      await routeConversation(page, mixed(), [{ id: 'c1', after: 10 }]);
      await open(page);
      await expect(bars(page)).toHaveCount(6);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await column(page).getByRole('button', { name: 'Jump to message: Fix the login' }).hover();
      await expect(page.getByRole('tooltip')).toBeVisible();
      if (SCREENSHOT_DIR) await page.locator('[data-conversation-panel]').screenshot({ path: path.join(SCREENSHOT_DIR, `message-bars-${theme}-${mode}.png`) });
    });
  }
}

test('beside the default left side and the Activity feed there is no room at 1440 px; closing the feed makes it', async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem('overdeck.ui.leftColumnWidth'));
  await routeConversation(page, mixed(), [{ id: 'c1', after: 10 }]);
  await open(page);
  await expect(page.getByTestId('right-column')).toBeVisible();
  await expect(bars(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(bars(page)).toHaveCount(6);
});
