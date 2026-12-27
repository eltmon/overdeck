// playwright-ci: exclude measures main-thread time, which depends on the machine
/**
 * Scrolling a conversation of 20,000 loaded messages with the message bars
 * (PAN-7204 NFR-2): at the speed of a fast wheel, about 180 messages a second, no
 * task on the main thread is longer than 50 ms.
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
    localStorage.setItem('overdeck.ui.leftColumnWidth', '212'); // the bars need 848 px (PAN-7480)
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

  /** Long tasks while the timeline scrolls up by `rows` rows in each frame, in ten places from its end to its start. */
  const scroll = (rows: number, framesInPlace: number) => timeline.evaluate(async (el, { rows, framesInPlace, count }) => {
    const { longTasks: tasks } = window as unknown as { longTasks: number[] };
    const found: number[] = [];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    const rowHeight = el.scrollHeight / count;
    el.dispatchEvent(new WheelEvent('wheel'));
    for (let place = 10; place >= 1; place--) {
      // Going to a place is not scrolling, so its own work does not count.
      el.scrollTop = (el.scrollHeight - el.clientHeight) * (place / 10);
      await settle();
      tasks.length = 0;
      for (let frame = 0; frame < framesInPlace; frame++) {
        el.scrollTop -= rowHeight * rows;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      await settle();
      found.push(...tasks);
    }
    return found;
  }, { rows, framesInPlace, count: MESSAGES });
  const summary = (tasks: number[]) => `${tasks.length} long tasks, longest ${Math.max(0, ...tasks)} ms`;

  const wheel = await scroll(3, 60);
  // For the record only: a drag of the scrollbar over the whole conversation replaces the screen in every frame.
  const drag = await scroll(33, 60);
  console.log(`[pan-7204] fast wheel: ${summary(wheel)}; scrollbar drag: ${summary(drag)}; bars ${await page.locator('[data-bar]').count()}`);
  expect(wheel).toEqual([]);
});
