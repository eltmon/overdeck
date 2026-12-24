// playwright-ci: exclude measures main-thread time, which depends on the machine
/**
 * Scrolling a conversation of 20,000 loaded messages with the message bars
 * (PAN-7204 NFR-2): no task on the main thread is longer than 50 ms.
 *
 * Runs against an isolated dashboard; `npm run build` first. Run it on main and
 * on the branch, one after the other, and compare the printed numbers.
 */
import { expect, test } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { answer, ask, CONVERSATION_ID, routeConversation } from './fixtures/message-bars.js';

test.setTimeout(180_000);
test.use({ viewport: { width: 1440, height: 900 } });

const MESSAGES = 20_000;
let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

test('scrolling 20,000 messages has no long task', async ({ page }) => {
  await page.addInitScript(() => {
    const tasks: number[] = [];
    (window as unknown as { longTasks: number[] }).longTasks = tasks;
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) tasks.push(Math.round(entry.duration)); }).observe({ type: 'longtask' });
  });
  // One page holds everything, so the whole history is loaded before the measurement on both branches.
  await routeConversation(page, Array.from({ length: MESSAGES }, (_, i) => (i % 5 === 0 ? ask(i, 'typed', `Question ${i}`) : answer(i, `Answer ${i}`))), [], MESSAGES);
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  const timeline = page.getByTestId('messages-timeline-scroll');
  await expect(page.locator('[data-search-row-id]').first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3_000);

  const longTasks = await timeline.evaluate(async (el) => {
    const { longTasks: tasks } = window as unknown as { longTasks: number[] };
    tasks.length = 0;
    const steps = 600;
    const from = el.scrollHeight;
    for (let i = 1; i <= steps; i++) {
      el.dispatchEvent(new WheelEvent('wheel'));
      el.scrollTop = from * (1 - i / steps);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    return [...tasks];
  });
  console.log(`[pan-7204] long tasks while scrolling: ${longTasks.length}, longest ${Math.max(0, ...longTasks)} ms, bars ${await page.locator('[data-bar]').count()}`);
  expect(longTasks).toEqual([]);
});
