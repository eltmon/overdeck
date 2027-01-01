/**
 * "My questions" of a conversation (PAN-7670), in a real browser: the button, the list, the jump, the bars, the
 * line after an absence and the reports of what was seen, on the desktop, in the Flywheel and at 390 px.
 *
 * Runs against an isolated dashboard with routed answers; `npm run build` first.
 * To save the screenshots:
 *
 *   cd src/dashboard/frontend && MY_QUESTIONS_SCREENSHOT_DIR=<dir> \\
 *     npx playwright test tests/pan-7670-my-questions.spec.ts -g screenshot
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { QuestionRow } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { answer, ask, CONVERSATION_ID, routeConversation, type Message } from './fixtures/message-bars.js';

test.setTimeout(90_000);
test.use({ viewport: { width: 1440, height: 900 } });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCREENSHOT_DIR = process.env.MY_QUESTIONS_SCREENSHOT_DIR;
let dashboard: IsolatedDashboard;

test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.leftColumnWidth', '212'); // the bars need 848 px (PAN-7480)
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

/** Long enough that an answer is taller than the screen. */
const PARAGRAPHS = [
  'The job starts at 2:00 and reads every file, also those that did not change since the night before.',
  'Most of the time goes into the photo folder. It has 41,000 files, and only about 30 of them change in a week.',
  'The copy itself is fast. The slow part is that each file is opened and compared first.',
  'I checked the last seven nights in the log. The shortest run took 3 hours and 10 minutes, the longest 4 hours.',
  'No run failed, and every copy could be opened again.',
  'The network is idle during that time, so it is not the reason.',
  'The machine is also awake for the whole run, which you may hear at night.',
];
const DETAILS = [...PARAGRAPHS, ...PARAGRAPHS].join('\n\n');

const REPEAT = 'Shall I repeat it every month?';

const messages = (): Message[] => [
  ask(1, 'typed', 'Why does the nightly backup take so long?'),
  answer(2, `It copies the whole disk every night.\n\n${DETAILS}\n\nShall I switch it to copies of the changes only?`),
  ask(3, 'typed', 'What does a larger disk cost, and can the old one stay as a spare?'),
  answer(4, `I looked at both.\n\n## Larger disk\n\nIt costs 180 euros.\n\n${DETAILS}\n\n## Old one as a spare\n\nYes, it has no errors.\n\n${DETAILS}`),
  ask(5, 'agent', 'The restore test is green', 'Checks'),
  answer(6, `The restore test worked on the spare machine.\n\n${REPEAT}`),
  ask(7, 'typed', 'Does a restore work without the network?'),
  answer(8, `Yes, the last copy is on the machine itself.\n\n${DETAILS}`),
  ask(9, 'typed', 'Thanks, please write that into the handbook'),
  answer(10, `It is in the handbook now.\n\n${DETAILS}`),
  ask(11, 'typed', 'Which machines have no backup yet?'),
];

const rowsOf = (all: readonly Message[]): QuestionRow[] => {
  const place = (i: number) => ({ messageId: `m${i}`, position: i, at: all.find((message) => message.sequence === i)!.createdAt });
  const row = (i: number, answerAt: number | null, sentence: string, extra: Partial<QuestionRow> = {}): QuestionRow => ({
    id: `m${i}`, ...place(i), label: all.find((message) => message.sequence === i)!.text,
    answer: answerAt === null ? null : { ...place(answerAt), sentence }, isNew: false, ...extra,
  });
  return [
    row(1, 2, 'It copies the whole disk every night.', { waits: { question: 'Shall I switch it to copies of the changes only?', ...place(2) } }),
    row(3, 4, 'It costs 180 euros.', { id: 'm3#0', part: { heading: 'Larger disk' }, isNew: true }),
    row(3, 4, 'Yes, it has no errors.', { id: 'm3#1', part: { heading: 'Old one as a spare' }, isNew: true }),
    { ...row(6, null, ''), label: 'The restore test worked on the spare machine.', asks: true, waits: { question: REPEAT, ...place(6) } },
    row(7, 8, 'Yes, the last copy is on the machine itself.', { isNew: true }),
    row(9, 10, 'It is in the handbook now.'),
    row(11, null, ''),
  ];
};

const button = (page: Page) => page.getByRole('button', { name: /^My questions/ });
const list = (page: Page) => page.getByRole('dialog', { name: 'My questions' });
const bar = (page: Page, name: string) => page.getByRole('navigation', { name: 'Messages in this conversation' }).getByRole('button', { name });
const awayLine = (page: Page) => page.getByText('While you were away: 3 new answers, and 2 questions wait for you.');
const timeline = (page: Page) => page.getByTestId('messages-timeline-scroll');
const messageIsOnScreen = (page: Page, id: string) => expect(page.locator(`[data-message-id="${id}"]`)).toBeInViewport({ timeout: 15_000 });

async function open(page: Page, all = messages()) {
  const routed = await routeConversation(page, all, [], undefined, { questions: rowsOf(all), title: 'Backups at home', cwd: '/srv/backups' });
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(button(page)).toBeVisible({ timeout: 30_000 });
  return routed;
}

/** The heading is near the top of the timeline, below the line. */
async function headingIsAtTheTop(page: Page, name: string): Promise<void> {
  await expect(async () => {
    const [box, heading] = await Promise.all([timeline(page).boundingBox(), page.getByRole('heading', { name }).boundingBox()]);
    const distance = heading!.y - box!.y;
    expect(distance).toBeGreaterThan(20);
    expect(distance).toBeLessThan(80);
  }).toPass({ timeout: 10_000 });
}

test('the button, the list, and the jump to the part of an answer', async ({ page }) => {
  await open(page);
  await expect(button(page)).toHaveText('My questions3 new, 2 wait for you');
  const left = () => page.locator('[class*="messagesTimelineInner"]').first().evaluate((el) => el.getBoundingClientRect().left);
  const before = await left();
  // Nothing of the header is cut off, also not beside the default side columns.
  const menu = page.getByRole('button', { name: 'More conversation actions' });
  await expect(menu).toBeInViewport({ ratio: 1 });
  const [panel, last] = await Promise.all([page.locator('[data-conversation-panel]').boundingBox(), menu.boundingBox()]);
  expect(last!.x + last!.width).toBeLessThanOrEqual(panel!.x + panel!.width);
  await button(page).click();
  await expect(list(page)).toBeVisible();
  expect(await left()).toBe(before);
  await expect(list(page).getByTestId('question-row')).toHaveCount(7);

  await list(page).getByRole('button', { name: /Old one as a spare/ }).click();
  await expect(list(page)).toHaveCount(0);
  await messageIsOnScreen(page, 'm4');
  await expect(page.getByText('Answer to: Old one as a spare')).toBeVisible();
  await headingIsAtTheTop(page, 'Old one as a spare');

  await timeline(page).evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel'));
    el.scrollTop = 0;
  });
  await expect(page.getByText('Answer to: Old one as a spare')).toHaveCount(0);
});

test('a jump to an answer that is not loaded', async ({ page }) => {
  const all = [...messages(), ...Array.from({ length: 300 }, (_, i) => (i % 10 === 0 ? ask(i + 12, 'agent', `Report ${i}`, 'Checks') : answer(i + 12, `Read ${i}. ${DETAILS.slice(0, 300)}`)))];
  const routed = await open(page, all);
  const release = routed.holdPages();
  await button(page).click();
  await list(page).getByRole('button', { name: /Larger disk/ }).click();
  await expect(list(page).getByText('Loading earlier messages…')).toBeVisible();
  release();
  await expect(list(page)).toHaveCount(0);
  await expect(page.getByText('Answer to: Larger disk')).toBeVisible();
  await headingIsAtTheTop(page, 'Larger disk');
});

test('the bars of a new answer and of a question that waits', async ({ page }) => {
  await open(page);
  const line = (name: string) => bar(page, name).evaluate((el) => {
    const drawn = el.firstElementChild!;
    const { width, height } = drawn.getBoundingClientRect();
    const colorOf = (token: string) => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = `var(${token})`;
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    };
    const color = getComputedStyle(drawn).backgroundColor;
    return { width, height, color: color === colorOf('--primary') ? 'primary' : color === colorOf('--warning') ? 'warning' : 'other' };
  });
  await expect(bar(page, 'Jump to message: Does a restore work without the network?. It has a new answer')).toBeVisible();
  // The colours fade in, each bar on its own.
  await expect.poll(() => line('Why does the nightly backup take so long?. It waits for you')).toEqual({ width: 16, height: 4, color: 'warning' });
  await expect.poll(() => line('Does a restore work without the network?. It has a new answer')).toEqual({ width: 16, height: 4, color: 'primary' });
  expect(await line('Which machines have no backup yet?')).toEqual({ width: 16, height: 2, color: 'other' });
});

test('a report that waits has a row and a bar at its place, and Done ends it', async ({ page }) => {
  const routed = await open(page);
  const reportBar = bar(page, `Jump to question: ${REPEAT}. It waits for you`);
  await expect(reportBar).toHaveAttribute('data-answer', 'waits');
  await reportBar.click();
  await messageIsOnScreen(page, 'm6');

  await button(page).click();
  const row = list(page).getByTestId('question-row').filter({ hasText: 'The restore test worked' });
  await expect(row).toContainText(`Waits for you: ${REPEAT}`);
  await expect(row).not.toContainText('No answer yet');
  await row.getByRole('button', { name: /^The restore test worked/ }).click();
  await expect(list(page)).toHaveCount(0);
  await messageIsOnScreen(page, 'm6');

  await button(page).click();
  const done = list(page).getByRole('button', { name: `Done: ${REPEAT}` });
  expect((await done.boundingBox())!.height).toBeGreaterThanOrEqual(24);
  await done.click();
  await expect(row).toHaveCount(0);
  await expect(list(page)).toBeFocused();
  await expect(button(page)).toHaveText(/1 waits for you/);
  await expect(list(page).getByRole('button', { name: 'Waits for me 1' })).toBeVisible();
  await expect(reportBar).toHaveCount(0);
  await expect.poll(() => routed.doneReports).toEqual([['m6']]);
  await page.reload();
  await expect(button(page)).toHaveText(/1 waits for you/, { timeout: 30_000 });
});

test('an answer on screen for a second is reported once, and its marks go', async ({ page }) => {
  const routed = await open(page);
  await button(page).click();
  await list(page).getByRole('button', { name: /Does a restore work/ }).click();
  await expect.poll(() => routed.seenReports).toEqual([['m8']]);
  await expect(button(page)).toHaveText('My questions2 new, 2 wait for you');
  await expect(page.locator('[data-bar="m7"]')).not.toHaveAttribute('data-answer');
  await page.waitForTimeout(1500);
  expect(routed.seenReports).toEqual([['m8']]);
  expect(routed.questionRequests).toHaveLength(1);
});

test('the line after an absence', async ({ page }) => {
  await open(page);
  await expect(awayLine(page)).toBeVisible();
  await page.getByRole('button', { name: 'Show them' }).click();
  await expect(awayLine(page)).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: 'New 3' })).toHaveAttribute('aria-pressed', 'true');
  await expect(list(page).getByTestId('question-row')).toHaveCount(3);
  await page.reload();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(awayLine(page)).toHaveCount(0);
  await expect(button(page)).toHaveText(/3 new/);
});

test('in the Flywheel', async ({ page }) => {
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8')) }));
  const all = messages();
  await routeConversation(page, all, [], undefined, { questions: rowsOf(all), name: 'conv-flywheel' });
  await page.goto(`${dashboard.baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });
  await expect(button(page)).toHaveText('My questions3 new, 2 wait for you', { timeout: 30_000 });
  await expect(awayLine(page)).toBeVisible();
  await button(page).click();
  await list(page).getByRole('button', { name: /Larger disk/ }).click();
  await expect(page.getByText('Answer to: Larger disk')).toBeVisible();
  await headingIsAtTheTop(page, 'Larger disk');
});

test.describe('on the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the list is 6 px from both sides, and Escape gives the focus back', async ({ page }) => {
    const all = messages();
    await routeConversation(page, all, [], undefined, { questions: rowsOf(all) });
    await page.goto(`${dashboard.baseUrl}/m?conversation=${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
    // The phone has the button in the sheet behind "⋯" (PAN-8340).
    const more = page.getByRole('button', { name: /^More conversation actions/ });
    const openList = async () => {
      await more.click();
      const row = page.getByRole('dialog', { name: 'This conversation' }).getByRole('button', { name: /^My questions/ });
      await expect(row).toContainText('2 wait for you');
      await row.click();
    };
    await expect(more).toBeInViewport({ timeout: 30_000 });
    await expect(more).toHaveAccessibleName('More conversation actions, 3 new answers, 2 questions wait for you');
    await expect(awayLine(page)).toBeInViewport();
    if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'phone-line.png') });

    await openList();
    await expect(list(page)).toBeInViewport();
    const [outer, inner] = await Promise.all([timeline(page).boundingBox(), list(page).boundingBox()]);
    expect(inner!.x - outer!.x).toBeCloseTo(6, 0);
    expect(outer!.x + outer!.width - inner!.x - inner!.width).toBeCloseTo(6, 0);
    if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'phone-list.png') });
    const done = list(page).getByRole('button', { name: `Done: ${REPEAT}` });
    await done.scrollIntoViewIfNeeded();
    await expect(done).toBeInViewport({ ratio: 1 });
    expect((await done.boundingBox())!.height).toBeGreaterThanOrEqual(24);
    await page.keyboard.press('Escape');
    await expect(list(page)).toHaveCount(0);
    await expect(more).toBeFocused();

    await openList();
    await list(page).getByRole('button', { name: /Old one as a spare/ }).click();
    await headingIsAtTheTop(page, 'Old one as a spare');
  });
});

test('scrolling 20,000 messages renders the same rows as without questions, and sends nothing', async ({ browser }) => {
  const count = 20_000;
  const all = Array.from({ length: count }, (_, i) => (i % 5 === 0 ? ask(i, 'typed', `Question ${i}`) : answer(i, `Answer ${i}`)));
  const questions = all.filter((message) => message.role === 'user').map(({ id, sequence, createdAt, text }): QuestionRow => ({
    id, messageId: id, position: sequence, at: createdAt, label: text, isNew: false,
    answer: { messageId: `m${sequence + 1}`, position: sequence + 1, at: all[sequence + 1]!.createdAt, sentence: `Answer ${sequence + 1}` },
  }));
  const rowsRendered = async (rows: readonly QuestionRow[]) => {
    const page = await browser.newPage();
    const routed = await routeConversation(page, all, [], count, { questions: rows });
    await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-search-row-id]').first()).toBeVisible({ timeout: 60_000 });
    await expect(button(page)).toHaveCount(rows.length > 0 ? 1 : 0);
    await page.waitForTimeout(1_500);
    const requests: string[] = [];
    page.on('request', (request) => { if (/\/conversations\/[^/]+\/(questions|read-state|messages|outline)/.test(request.url())) requests.push(request.url()); });
    const asked = routed.questionRequests.length;
    const added = await timeline(page).evaluate(async (el) => {
      let rowsAdded = 0;
      const observer = new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) if (node instanceof HTMLElement && node.dataset.searchRowId) rowsAdded += 1;
      });
      observer.observe(el, { childList: true, subtree: true });
      el.dispatchEvent(new WheelEvent('wheel'));
      for (let step = 0; step < 60; step++) {
        el.scrollTop -= 400;
        for (let frame = 0; frame < 3; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      observer.disconnect();
      return rowsAdded;
    });
    // Longer than the second after which an answer counts as seen.
    await page.waitForTimeout(1_200);
    expect(requests).toEqual([]);
    expect(routed.questionRequests).toHaveLength(asked);
    await page.close();
    return added;
  };
  const [without, withQuestions] = [await rowsRendered([]), await rowsRendered(questions)];
  expect(without).toBeGreaterThan(50);
  expect(withQuestions).toBe(without);
});

for (const mode of ['light', 'dark'] as const) {
  test(`screenshot ${mode}`, async ({ page }) => {
    await page.addInitScript((colors) => localStorage.setItem('overdeck.ui.theme', colors), mode);
    await open(page);
    await expect(awayLine(page)).toBeVisible();
    const shot = async (name: string) => {
      if (SCREENSHOT_DIR) await page.locator('[data-conversation-panel]').screenshot({ path: path.join(SCREENSHOT_DIR, `${name}-${mode}.png`) });
    };
    await shot('line');
    await button(page).click();
    await expect(list(page)).toBeVisible();
    await shot('list');
    await list(page).getByRole('button', { name: /Larger disk/ }).click();
    await headingIsAtTheTop(page, 'Larger disk');
    await shot('jump');
  });
}
