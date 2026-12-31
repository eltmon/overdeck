/**
 * PAN-8083: in a narrow window the whole issue scrolls. The row of tabs stays at the top of the drawer or the page, the
 * message box at its bottom, and between them a person reads every tab to its last line, under an open question with four
 * explained answers, a title of 120 characters and two repositories. At 1440 px the body of the tab scrolls as before.
 *
 * `toBeInViewport` is also true for text under the row or the message box, so the boxes are compared and the hit test
 * asks what is really on top.
 *
 * On an isolated dashboard with the seed of PAN-8027, in the browser context of the test. Every write is answered here.
 * `npm run build` first. With PAN_8083_WRITE=1 the pictures go to docs/screenshots/pan-8083/.
 *
 * PAN-8234 adds what needs the same seed: the ✕ at the end of the row of tabs, the room of the transcript beside a
 * question, and "Question" in the row. With PAN_8234_WRITE=1 its pictures go to docs/screenshots/pan-8234/.
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { usageHome } from './fixtures/issue-places.js';
import {
  body, card, closeButtons, closeInRow, coveredItems, dockBox, endOfConversation, fits, innerBoxesToEnd, issue, loaded, onTop,
  openIssue, type OpenOptions, OWN_INPUT, pick, picture, press, questionButton, readToEnd, REPO_ROOT, row, rowAtTop,
  scrollTop, shell, type Size, slot, startsUnderRow, tabOf, tabsOf, toTop, transcript, twoFrames, typesInDock,
  uncovered, wheelToEnd,
} from './fixtures/issue-scroll.js';

const PICTURES = path.join(REPO_ROOT, 'docs/screenshots/pan-8083');
const PICTURES_8234 = path.join(REPO_ROOT, 'docs/screenshots/pan-8234');

let dashboard: IsolatedDashboard;
let usage: ReturnType<typeof usageHome>;
test.setTimeout(150_000);
// One dashboard for each worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });
test.beforeAll(async () => {
  usage = usageHome();
  dashboard = await startIsolatedDashboard({ env: usage.env });
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (usage) rmSync(usage.scratch, { recursive: true, force: true });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const open = (page: Page, size: Size, options?: OpenOptions) => openIssue(page, dashboard.baseUrl, size, options);

/** From the end of Overview to Plan, whose answer waits: until then the tab is too short for its start to reach the row. */
async function pressPlanBeforeItLoads(page: Page, size: Size): Promise<() => void> {
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(/\/api\/workspaces\/PAN-101\/plan(\?.*)?$/, async (route) => { await held; await route.fallback(); });
  await wheelToEnd(page, size);
  await press(tabOf(page, size, 'Plan'));
  await twoFrames(page);
  return answer;
}

for (const size of ['drawer', 'page'] as const) {
  test(`the wheel over any part moves the whole issue, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    const parts: Array<[string, Locator, { x: number; y: number }?]> = [
      ['the title', issue(page, size).locator('[data-section="Header bar"]')],
      ['the sentence', issue(page, size).getByTestId('status-narrative')],
      ['the question', card(page, size).getByRole('button', { name: /The last one/ })],
      ['the row of tabs', row(page, size), { x: 4, y: 4 }],
      ['the message box', dockBox(page, size)],
    ];
    for (const [name, part, position] of parts) {
      await toTop(page, size);
      // Scrolls the part into view if it has to, and notes where the issue stands then.
      await part.hover(position ? { position } : undefined);
      const before = await scrollTop(page, size);
      await page.mouse.wheel(0, 200);
      await expect.poll(() => scrollTop(page, size), { message: name }).toBeGreaterThan(before);
    }
    // The body of the tab, when it is under the pointer.
    await toTop(page, size);
    await row(page, size).evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const tabs = (await row(page, size).boundingBox())!;
    const before = await scrollTop(page, size);
    await page.mouse.move(195, tabs.y + tabs.height + 40);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => scrollTop(page, size), { message: 'the body of the tab' }).toBeGreaterThan(before);
    await wheelToEnd(page, size);
    await rowAtTop(page, size, 'at the end');
    // The content has passed under the row: the body starts above its lower edge.
    const [rowBox, bodyBox] = [(await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    expect(bodyBox.y).toBeLessThan(rowBox.y + rowBox.height);
    // The focus on a tab of the stuck row moves nothing, and what is scrolled into view lands below the row.
    const end = await scrollTop(page, size);
    await row(page, size).getByRole('tab', { name: 'Overview' }).focus();
    expect(await scrollTop(page, size), 'the focus on a tab').toBe(end);
    // A real click in the message box, and typing there, move nothing either.
    const input = (await dockBox(page, size).boundingBox())!;
    await page.mouse.click(input.x + 20, input.y + input.height / 2);
    await page.keyboard.type('One');
    expect(await scrollTop(page, size), 'typing in the message box').toBe(end);
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    const panel = body(page, size).getByTestId('drawer-tab-panel-overview');
    await panel.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const [stuck, shown] = [(await row(page, size).boundingBox())!, (await panel.boundingBox())!];
    expect(shown.y, 'the start of the tab is not under the row').toBeGreaterThanOrEqual(stuck.y + stuck.height - 0.5);
    await fits(page, size, size);
  });

  test(`the question, each tab and the message box, ${size}, at 390 px`, async ({ page }) => {
    const { answers } = await open(page, size);
    expect(await shell(page, size).evaluate((element) => element.scrollTop), 'opening the issue scrolls nothing').toBe(0);
    for (const tab of tabsOf(size)) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await toTop(page, size);
      if (OWN_INPUT.includes(tab)) await expect(dockBox(page, size), tab).toHaveCount(0);
      else await typesInDock(page, size, tab);
      await readToEnd(page, size, tab);
      await rowAtTop(page, size, tab);
      await fits(page, size, tab);
      if (tab === 'Conversation') {
        const own = body(page, size).locator('[contenteditable="true"]');
        await own.scrollIntoViewIfNeeded();
        await uncovered(page, size, own, 'the input of the conversation');
        const before = await scrollTop(page, size);
        await own.click();
        await page.keyboard.type('One moment');
        await expect(own).toHaveText('One moment');
        expect(await scrollTop(page, size), 'typing in the conversation does not move the issue').toBe(before);
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Backspace');
      }
      if (tab === 'Folder') {
        const terminal = body(page, size).getByTestId('folder-agent-terminal').locator('.xterm');
        await terminal.scrollIntoViewIfNeeded();
        await expect(terminal).toBeInViewport({ ratio: 0.9 });
      }
    }

    // The question last, because the card goes with the answer.
    await toTop(page, size);
    await pick(page, size, 'Overview');
    const slot = issue(page, size).locator('[data-section="NeedsYouSlot"]');
    expect(await slot.evaluate((element) => [element, ...element.querySelectorAll('*')]
      .filter((node) => ['auto', 'scroll'].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1)
      .map((node) => node.className)), 'the card has no scroller of its own').toEqual([]);
    expect(await slot.locator('> div').evaluate((element) => getComputedStyle(element).overflowY)).toBe('visible');
    const option = card(page, size).getByRole('button', { name: /Ask every time/ });
    await option.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await uncovered(page, size, option, 'the last answer');
    await option.click();
    const own = card(page, size).getByRole('textbox', { name: 'Your answer' });
    await own.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await uncovered(page, size, own, 'the answer box');
    const send = card(page, size).getByRole('button', { name: 'Send', exact: true });
    await uncovered(page, size, send, 'Send');
    await send.click();
    await expect.poll(() => answers.length).toBe(1);
    await expect(card(page, size)).toHaveCount(0);
    expect(answers).toHaveLength(1);
  });

  test(`a press that opens a tab shows its start, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    expect(await scrollTop(page, size), 'loading the issue scrolls nothing').toBe(0);
    await wheelToEnd(page, size);
    await press(tabOf(page, size, 'Plan'));
    await startsUnderRow(page, size, 'Plan, from the end of Overview');

    await press(tabOf(page, size, 'Repositories'));
    await loaded(page, size, 'Repositories');
    await wheelToEnd(page, size);
    await press(body(page, size).getByTestId('ticket-gather-prs'));
    await expect(body(page, size).locator('[data-section="Gather panel"]')).toBeVisible();
    await startsUnderRow(page, size, 'the gather panel');

    // At the top the question leaves less than 200 px for the tab, and the step "Work" is up there.
    await press(tabOf(page, size, 'Overview'));
    await toTop(page, size);
    await press(issue(page, size).locator('[data-testid="drawer-pipeline-strip"] button[data-phase="work"]'));
    await expect(tabOf(page, size, 'Conversation')).toHaveAttribute('aria-selected', 'true');
    await startsUnderRow(page, size, 'Conversation, from the step Work');
  });

  test(`a press shows the start of a tab that loads late, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    const answer = await pressPlanBeforeItLoads(page, size);
    answer();
    await loaded(page, size, 'Plan');
    await expect.poll(async () => Math.abs(Math.round((await row(page, size).boundingBox())!.y - (await shell(page, size).boundingBox())!.y)), { message: 'the row of tabs stands at the top' }).toBeLessThanOrEqual(1);
    await startsUnderRow(page, size, 'Plan, once it is there');
  });

  test(`a tab that loads late leaves the page to a person who moved, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    const answer = await pressPlanBeforeItLoads(page, size);
    await shell(page, size).dispatchEvent('pointerdown');
    const before = await scrollTop(page, size);
    answer();
    await loaded(page, size, 'Plan');
    await twoFrames(page);
    expect(await scrollTop(page, size)).toBe(before);
  });

  test(`a press leaves the issue where it is when the tab shows enough, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false });
    await loaded(page, size, 'Overview');
    const tabs = (await row(page, size).boundingBox())!;
    expect(844 - tabs.y - tabs.height, 'more than 200 px of the tab show').toBeGreaterThan(300);
    await press(tabOf(page, size, 'Activity'));
    await loaded(page, size, 'Activity');
    expect(await scrollTop(page, size)).toBe(0);
  });

  test(`without a question the message box takes text on every tab, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false });
    for (const tab of tabsOf(size)) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await toTop(page, size);
      if (OWN_INPUT.includes(tab)) continue;
      await typesInDock(page, size, tab);
      await readToEnd(page, size, tab);
      await typesInDock(page, size, `${tab}, at the end`);
    }
  });

  test(`an open Actions menu stands above the row of tabs and the message box, ${size}, at 390 px`, async ({ page }) => {
    // Without a question: under one the row of tabs starts below where the menu ends.
    await open(page, size, { asking: false });
    await issue(page, size).getByTestId('issue-action-overflow-button').first().click();
    const menu = page.getByRole('menu').first();
    await expect(menu).toBeVisible();
    // Until its read answers, the menu holds a disabled "Reading…" item, which takes no pointer.
    await expect(menu.getByTestId('plan-ahead-unread')).toHaveCount(0);
    const tabs = (await row(page, size).boundingBox())!;
    const box = (await menu.boundingBox())!;
    expect(box.y + box.height, 'the menu reaches over the row of tabs').toBeGreaterThan(tabs.y);
    expect(await coveredItems(menu)).toEqual([]);
  });

  test(`at 1440 px the body scrolls and the ${size} does not`, async ({ page }) => {
    await open(page, size, { width: 1440 });
    await loaded(page, size, 'Overview');
    expect(await row(page, size).evaluate((element) => getComputedStyle(element).position)).toBe('static');
    expect(await shell(page, size).evaluate((element) => element.scrollHeight - element.clientHeight), 'the shell has no scroll range').toBeLessThanOrEqual(0);
    await press(tabOf(page, size, 'Activity'));
    await loaded(page, size, 'Activity');
    expect(await scrollTop(page, size), 'a press moves nothing').toBe(0);
    await press(tabOf(page, size, 'Overview'));
    await loaded(page, size, 'Overview');
    expect(await body(page, size).evaluate((element) => element.scrollHeight - element.clientHeight), 'the body has one').toBeGreaterThan(0);

    // The divider still has its limit, also with a stored height that no window has.
    await page.evaluate(() => localStorage.setItem('overdeck.ui.composerEditorHeight', '5000'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(issue(page, size).locator('[data-testid="composer-resize-frame"][data-composer-height-restored]')).toBeVisible();
    const view = (await issue(page, size).locator('[data-component="issue-detail"]').boundingBox())!;
    const editor = (await issue(page, size).locator('[data-composer-editor]').last().boundingBox())!;
    expect(editor.height).toBeLessThanOrEqual(view.height * 0.7);
  });
}

/** Where the body of the tab starts in the content of the drawer, which no scroll position changes. */
const bodyStart = async (page: Page) => (await body(page, 'drawer').boundingBox())!.y + await scrollTop(page, 'drawer');

test('the ✕ stays in reach, at 390 px', async ({ page }) => {
  await open(page, 'drawer');
  await loaded(page, 'drawer', 'Overview');
  for (const tab of ['Overview', 'Conversation']) {
    await toTop(page, 'drawer');
    await pick(page, 'drawer', tab);
    await loaded(page, 'drawer', tab);
    await toTop(page, 'drawer');
    await expect(closeButtons(page), `${tab}, at the top`).toHaveCount(1);
    const [rowHeight, start] = [(await row(page, 'drawer').boundingBox())!.height, await bodyStart(page)];

    await wheelToEnd(page, 'drawer');
    await expect(closeInRow(page), tab).toBeVisible();
    expect(await closeButtons(page).evaluateAll((buttons) => buttons.filter((button) => {
      const [box, frame] = [button.getBoundingClientRect(), button.closest('[data-issue-scroller]')!.getBoundingClientRect()];
      return box.bottom > frame.top && box.top < frame.bottom;
    }).length), `${tab}: one in sight`).toBe(1);
    const [tabs, box] = [(await row(page, 'drawer').boundingBox())!, (await closeInRow(page).boundingBox())!];
    expect(box.width, tab).toBeGreaterThanOrEqual(44);
    expect(box.height, tab).toBeGreaterThanOrEqual(44);
    expect(Math.abs(tabs.y + tabs.height - box.y - box.height), `${tab}: in the last line of the row`).toBeLessThanOrEqual(1.5);
    expect(await closeInRow(page).evaluate((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const [x, y] = [(left + right) / 2, (top + bottom) / 2];
      return [[x, y], [left + 2, y], [right - 2, y], [x, top + 2], [x, bottom - 2]].every(([atX, atY]) => element.contains(document.elementFromPoint(atX!, atY!)));
    }), `${tab}: nothing covers it`).toBe(true);
    expect(tabs.height, `${tab}: the row keeps its height`).toBe(rowHeight);
    expect(await bodyStart(page), `${tab}: the tab keeps its distance to the row`).toBeCloseTo(start, 0);
  }

  await toTop(page, 'drawer');
  await expect(closeButtons(page), 'back at the top').toHaveCount(1);
  await wheelToEnd(page, 'drawer');
  await closeInRow(page).click();
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, 'drawer');
  await wheelToEnd(page, 'drawer');
  await expect(closeInRow(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, 'drawer', { width: 1440 });
  await loaded(page, 'drawer', 'Overview');
  await innerBoxesToEnd(page, 'drawer');
  await expect(closeButtons(page), 'at 1440 px').toHaveCount(1);
});

test('Question and the ✕ stand side by side in the row, drawer, at 390 px', async ({ page }) => {
  await open(page, 'drawer');
  await loaded(page, 'drawer', 'Overview');
  const rowHeight = (await row(page, 'drawer').boundingBox())!.height;
  await wheelToEnd(page, 'drawer');
  await expect(questionButton(page, 'drawer')).toBeVisible();
  await expect(closeInRow(page)).toBeVisible();
  const [asked, close] = [(await questionButton(page, 'drawer').boundingBox())!, (await closeInRow(page).boundingBox())!];
  expect(asked.x + asked.width, 'no overlap').toBeLessThanOrEqual(close.x + 0.5);
  expect(Math.abs(asked.y - close.y), 'side by side').toBeLessThanOrEqual(1);
  expect(await onTop(questionButton(page, 'drawer')), 'Question').toBe(true);
  expect(await onTop(closeInRow(page)), 'the ✕').toBe(true);
  expect((await row(page, 'drawer').boundingBox())!.height, 'the row keeps its height').toBe(rowHeight);
  // Its text stays in its place also in the font of another theme.
  for (const theme of ['ledger', 'broadsheet']) {
    expect(await questionButton(page, 'drawer').evaluate(async (element, name) => {
      document.documentElement.dataset['theme'] = name;
      await document.fonts.ready;
      return element.getBoundingClientRect().width - element.parentElement!.getBoundingClientRect().width;
    }, theme), theme).toBeLessThanOrEqual(0);
  }
});

for (const size of ['drawer', 'page'] as const) {
  test(`with a question, the transcript shows three messages, ${size}, at 390 px`, async ({ page }) => {
    for (const agents of [1, 5]) {
      for (const height of [844, 664]) {
        const name = `${agents} agents, ${height} px`;
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await open(page, size, { agents, height });
        if (agents > 1) await pick(page, size, 'Conversation');
        if (agents > 1) await expect(body(page, size).getByTestId('issue-session-list').locator('li'), name).toHaveCount(agents);
        await endOfConversation(page, size);
        await expect.poll(async () => {
          const { shown, three } = await transcript(page, size);
          return three > 0 ? shown - three : -1;
        }, { message: name }).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test(`one press leads back to the question, ${size}, at 390 px`, async ({ page }) => {
    const { answers } = await open(page, size);
    await loaded(page, size, 'Overview');
    await expect(questionButton(page, size), 'the card is in sight').toHaveCount(0);
    for (const tab of ['Conversation', 'Overview']) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await wheelToEnd(page, size);
      await questionButton(page, size).click();
      await expect(questionButton(page, size), tab).toHaveCount(0);
      await expect(slot(page, size), tab).toBeFocused();
      await uncovered(page, size, card(page, size).getByText('Which project should open first?'), `${tab}: the title of the card`);
    }

    await card(page, size).getByRole('button', { name: /Ask every time/ }).click();
    await card(page, size).getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => answers.length).toBe(1);
    await expect(card(page, size)).toHaveCount(0);
    await wheelToEnd(page, size);
    await expect(questionButton(page, size), 'after the answer').toHaveCount(0);
    expect(answers).toHaveLength(1);
  });

  test(`without a question the Conversation tab stays as it was, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false, tab: 'session' });
    await loaded(page, size, 'Conversation');
    await expect(body(page, size).locator('[contenteditable="true"]'), 'the input is whole in the window').toBeInViewport({ ratio: 1 });
    expect(await scrollTop(page, size)).toBe(0);
    await wheelToEnd(page, size);
    await expect(questionButton(page, size)).toHaveCount(0);
  });

  test(`at 1440 px a question gives the ${size} no Question and the pane no floor`, async ({ page }) => {
    await open(page, size, { width: 1440, tab: 'session' });
    await loaded(page, size, 'Conversation');
    await expect(questionButton(page, size)).toHaveCount(0);
    expect(await body(page, size).locator('[data-section="DrawerAgentSession"]').evaluate((element) => getComputedStyle(element).minHeight)).toBe('0px');
    await innerBoxesToEnd(page, size);
    await expect(questionButton(page, size), 'after a scroll').toHaveCount(0);
    await expect(closeButtons(page), 'only the ✕ of the drawer').toHaveCount(size === 'drawer' ? 1 : 0);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of a question at 390 px, ${theme}: the end of Conversation, and after Question`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { theme });
      await endOfConversation(page, size);
      await picture(page, `${size}-conversation-390-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await questionButton(page, size).click();
      await expect(questionButton(page, size)).toHaveCount(0);
      await picture(page, `${size}-question-390-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of a question at 1440 px, ${theme}`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { width: 1440, theme, tab: 'session' });
      await loaded(page, size, 'Conversation');
      await picture(page, `${size}-conversation-1440-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures at 390 px, ${theme}: top, middle and end`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { theme });
      await loaded(page, size, 'Overview');
      await picture(page, `${size}-top-390-${theme}`, PICTURES, 'PAN_8083_WRITE');
      await shell(page, size).evaluate((element) => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2; });
      await rowAtTop(page, size, 'middle');
      await picture(page, `${size}-middle-390-${theme}`, PICTURES, 'PAN_8083_WRITE');
      await wheelToEnd(page, size);
      await picture(page, `${size}-end-390-${theme}`, PICTURES, 'PAN_8083_WRITE');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}
