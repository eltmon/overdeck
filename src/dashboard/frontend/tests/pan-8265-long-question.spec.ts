/**
 * PAN-8265: from 640 px on, a question that leaves the tab less than 360 px makes the whole issue scroll, as a narrow
 * window always does. A short question, and an issue without one, keep every place and size.
 *
 * The tests compare with a value of the same run, because text is not equally high on every machine. Only "places and
 * sizes" compares with a file: PAN_8265_BOXES=main writes .pan/uat/pan-8265/boxes-main.json from a build of main, and
 * PAN_8265_BOXES=branch compares with it.
 *
 * `npm run build` first. With PAN_8265_WRITE=1 the pictures go to docs/screenshots/pan-8265/.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { flywheelRequest, flywheelStatusAsking, usageHome } from './fixtures/issue-places.js';
import {
  body, card, closeButtons, closeInRow, coveredItems, endOfConversation, innerBoxesToEnd, issue, LAST_MESSAGE, loaded, LONG_QUESTION, openIssue, type OpenOptions, pick, picture,
  questionButton, REPO_ROOT, row, scrollTop, shell, type Size, slot, toTop, typesInDock, uncovered, wheelToEnd,
} from './fixtures/issue-scroll.js';

const BOXES = path.join(REPO_ROOT, '.pan/uat/pan-8265/boxes-main.json');
const PICTURES = path.join(REPO_ROOT, 'docs/screenshots/pan-8265');
const SIZES = ['drawer', 'page'] as const;
const WIDTHS = [700, 900, 1100, 1440] as const;
/** Higher than the window at every width, so that the row of tabs is out of sight below while the header is above. */
const TWO_QUESTIONS = [LONG_QUESTION[0]!, { ...LONG_QUESTION[0]!, question: 'Which project should open after that one?' }];
const SHORT_QUESTION = [{ question: 'Which project should open first?', options: [{ label: 'The last one' }, { label: 'The first in the list' }] }];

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

const open = async (page: Page, size: Size, options: OpenOptions) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  return openIssue(page, dashboard.baseUrl, size, { height: 900, ...options });
};

const wholeScroll = (page: Page, size: Size) => shell(page, size).evaluate((element) => element.hasAttribute('data-whole-scroll'));
const scrollRange = (page: Page, size: Size) => shell(page, size).evaluate((element) => element.scrollHeight - element.clientHeight);
const heightOfRow = async (page: Page, size: Size) => (await row(page, size).boundingBox())!.height;

const VIEWS = { transcript: { tab: 'session', part: '[data-testid="messages-timeline-scroll"]' }, terminal: { tab: 'terminal', part: '.xterm' } } as const;
type View = keyof typeof VIEWS;

/** How many px of the transcript or the terminal are in sight at the end of the scroll, below the row of tabs. */
async function shownAtEnd(page: Page, size: Size, view: View): Promise<number> {
  const part = body(page, size).locator(VIEWS[view].part).first();
  await expect(part).toBeVisible({ timeout: 30_000 });
  if (view === 'transcript') await loaded(page, size, 'Conversation');
  await innerBoxesToEnd(page, size);
  await wheelToEnd(page, size);
  return part.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const frame = element.closest('[data-issue-scroller]')!.getBoundingClientRect();
    const rowBottom = element.closest('[data-component="issue-detail"]')!.querySelector('[data-section="DrawerTabs"]')!.getBoundingClientRect().bottom;
    return Math.round(Math.min(box.bottom, frame.bottom) - Math.max(box.top, rowBottom));
  });
}

for (const size of SIZES) {
  for (const view of ['transcript', 'terminal'] as const) {
    test(`a long question leaves the ${view} its room, ${size}`, async ({ page }) => {
      for (const width of WIDTHS) {
        await open(page, size, { width, asking: false, tab: VIEWS[view].tab });
        const without = await shownAtEnd(page, size, view);
        expect(without, `${width} px, without a question`).toBeGreaterThan(200);
        expect(await wholeScroll(page, size), `${width} px, without a question`).toBe(false);
        await expect(closeButtons(page), `${width} px, without a question`).toHaveCount(size === 'drawer' ? 1 : 0);

        await open(page, size, { width, tab: VIEWS[view].tab });
        await expect.poll(() => wholeScroll(page, size), { message: `${width} px` }).toBe(true);
        expect(await scrollTop(page, size), `${width} px: opening the issue scrolls nothing`).toBe(0);
        expect(await shownAtEnd(page, size, view), `${width} px, with the question`).toBeGreaterThanOrEqual(without);
      }
    });
  }

  test(`one press leads back to a long question, ${size}`, async ({ page }) => {
    for (const width of WIDTHS) {
      await open(page, size, { width, tab: 'session' });
      for (const tab of ['Conversation', 'Overview']) {
        const name = `${width} px, ${tab}`;
        await toTop(page, size);
        await pick(page, size, tab);
        await loaded(page, size, tab);
        await toTop(page, size);
        await expect(questionButton(page, size), `${name}: the card is in sight`).toHaveCount(0);
        const height = await heightOfRow(page, size);
        await wheelToEnd(page, size);
        await expect(questionButton(page, size), name).toBeVisible();
        expect(await heightOfRow(page, size), `${name}: the row keeps its height`).toBe(height);
        await questionButton(page, size).click();
        await expect(slot(page, size), name).toBeFocused();
        await uncovered(page, size, card(page, size).getByText('Which project should open first?'), `${name}: the title of the card`);
        await expect(questionButton(page, size), name).toHaveCount(0);
        expect(await heightOfRow(page, size), `${name}: the row keeps its height after the press`).toBe(height);
      }
    }
  });

  test(`a short question changes nothing, ${size}`, async ({ page }) => {
    for (const width of WIDTHS) {
      await open(page, size, { width, questions: SHORT_QUESTION, tab: 'session' });
      await loaded(page, size, 'Conversation');
      expect(await wholeScroll(page, size), `${width} px`).toBe(false);
      expect(await scrollRange(page, size), `${width} px: the shell has no scroll range`).toBeLessThanOrEqual(0);
      await expect(body(page, size).locator('[contenteditable="true"]'), `${width} px: the input is whole in the window`).toBeInViewport({ ratio: 1 });
      await expect(questionButton(page, size)).toHaveCount(0);
      await expect(closeButtons(page), `${width} px: only the ✕ of the header`).toHaveCount(size === 'drawer' ? 1 : 0);
    }
  });

  test(`a low window with a long question, ${size}`, async ({ page }) => {
    await open(page, size, { width: 1440, height: 700 });
    await loaded(page, size, 'Overview');
    await typesInDock(page, size, 'at the top');
    await endOfConversation(page, size);
    await uncovered(page, size, body(page, size).getByText(LAST_MESSAGE), 'the last message');
    const input = body(page, size).locator('[contenteditable="true"]');
    await uncovered(page, size, input, 'the input of the conversation');
    const before = await scrollTop(page, size);
    await input.click();
    await page.keyboard.type('One moment');
    await expect(input).toHaveText('One moment');
    expect(await scrollTop(page, size), 'typing does not move the issue').toBe(before);
  });

  test(`a question that arrives does not scroll the issue, ${size}`, async ({ page }) => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const url = 'https://github.com/acme/overdeck/issues/101';
    const requests = Array.from({ length: 8 }, (_, index) => flywheelRequest(`Approve step ${index + 1} of PAN-101`, url, `Step ${index + 1} of [PAN-101](${url}) waits for you, and the agent goes on with the other steps until then.`));
    await open(page, size, {
      width: 1100, asking: false,
      before: () => page.route('**/api/flywheel/status', async (route) => { await held; await route.fulfill({ json: flywheelStatusAsking(...requests) }); }),
    });
    await loaded(page, size, 'Overview');
    expect(await wholeScroll(page, size)).toBe(false);
    expect(await scrollTop(page, size)).toBe(0);
    answer();
    await expect(slot(page, size).getByText(/^Step 8 of/)).toBeAttached();
    await expect.poll(() => wholeScroll(page, size)).toBe(true);
    expect(await scrollTop(page, size)).toBe(0);
  });

  test(`after the answer the issue is as before, ${size}`, async ({ page }) => {
    const { answers } = await open(page, size, { width: 1100, tab: 'session' });
    await loaded(page, size, 'Conversation');
    await wheelToEnd(page, size);
    await questionButton(page, size).click();
    await card(page, size).getByRole('button', { name: /Ask every time/ }).click();
    await card(page, size).getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => answers.length).toBe(1);
    await expect(card(page, size)).toHaveCount(0);
    expect(await wholeScroll(page, size)).toBe(false);
    expect(await scrollRange(page, size)).toBeLessThanOrEqual(0);
    await expect(body(page, size).locator('[contenteditable="true"]')).toBeInViewport({ ratio: 1 });
    // The next question starts at the top. The body is high here, so that the shell has somewhere to scroll to.
    expect(await shell(page, size).evaluate((element) => {
      element.querySelector<HTMLElement>('[data-section="Detail Tabs"] + div')!.style.minHeight = '2000px';
      element.setAttribute('data-whole-scroll', '');
      return [element.scrollHeight > element.clientHeight, element.scrollTop];
    })).toEqual([true, 0]);
  });
}

test('the Actions menu and the message box beside a long question, page, at 1100 px', async ({ page }) => {
  await open(page, 'page', { width: 1100 });
  await expect.poll(() => wholeScroll(page, 'page')).toBe(true);
  await issue(page, 'page').getByTestId('issue-action-overflow-button').first().click();
  const menu = page.getByRole('menu').first();
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('plan-ahead-unread')).toHaveCount(0);
  expect(await coveredItems(menu)).toEqual([]);
  await page.keyboard.press('Escape');

  // The issue is higher than the window now, but the limit of the message box is not.
  await page.evaluate(() => localStorage.setItem('overdeck.ui.composerEditorHeight', '5000'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(issue(page, 'page').locator('[data-testid="composer-resize-frame"][data-composer-height-restored]')).toBeAttached();
  await expect.poll(() => wholeScroll(page, 'page')).toBe(true);
  await expect.poll(() => shell(page, 'page').evaluate((element) => element.querySelector('[data-message-dock]')!.getBoundingClientRect().height / element.clientHeight)).toBeLessThanOrEqual(0.7);
});

for (const width of [390, 1100]) {
  test(`exactly one ✕ at each step of the scroll, drawer, at ${width} px`, async ({ page }) => {
    await open(page, 'drawer', { width, height: width === 390 ? 844 : 900, questions: TWO_QUESTIONS });
    await loaded(page, 'drawer', 'Overview');
    const drawer = shell(page, 'drawer');
    const inGap = drawer.locator('[data-close-slot]').getByRole('button', { name: 'Close issue drawer' });
    const range = await scrollRange(page, 'drawer');
    const seen = new Map<string, number>();
    for (let top = 0; top < range + 40; top += 40) {
      await drawer.evaluate((element, to) => { element.scrollTop = to; }, top);
      // In one go: the button changes its place between two calls.
      await expect.poll(() => drawer.evaluate((element) => {
        const frame = element.getBoundingClientRect();
        const inSight = [...element.querySelectorAll('button[aria-label="Close issue drawer"]')].filter((button) => {
          const box = button.getBoundingClientRect();
          return box.bottom > frame.top && box.top < frame.bottom;
        });
        return inSight.map((button) => {
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2));
        });
      }), { message: `scrolled to ${top}` }).toEqual([true]);
      const place = await inGap.count() ? 'gap' : await closeInRow(page).count() ? 'row' : 'header';
      if (!seen.has(place)) seen.set(place, top);
    }
    expect([...seen.keys()]).toEqual(['header', 'gap', 'row']);

    const start = seen.get('gap')!;
    const toGap = () => drawer.evaluate((element, to) => { element.scrollTop = to; }, start);
    await toGap();
    await expect(inGap).toBeVisible();
    const box = (await inGap.boundingBox())!;
    expect([box.width, box.height]).toEqual([44, 44]);
    await inGap.hover();
    await page.mouse.wheel(0, 40);
    await expect.poll(() => scrollTop(page, 'drawer'), { message: 'the wheel over the ✕' }).toBeGreaterThan(start);
    await toGap();
    await inGap.click();
    await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
  });
}

for (const width of [390, 1100]) {
  test(`Question and the ✕ stand on the line of the tabs, drawer, at ${width} px`, async ({ page }) => {
    await open(page, 'drawer', { width, height: width === 390 ? 844 : 900 });
    // The last tab, because the line under the chosen one is then in the last line of the row.
    await pick(page, 'drawer', 'Skills');
    await loaded(page, 'drawer', 'Skills');
    await wheelToEnd(page, 'drawer');
    await expect(questionButton(page, 'drawer')).toBeVisible();
    await expect(closeInRow(page)).toBeVisible();
    const found = await row(page, 'drawer').evaluate((element) => {
      const middle = ({ top, bottom }: DOMRect) => (top + bottom) / 2;
      const word = (part: Element) => {
        const text = [...part.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
        const range = document.createRange();
        range.selectNodeContents(text);
        return middle(range.getBoundingClientRect());
      };
      const buttons = [...element.querySelectorAll('[data-row-end] button')];
      const names = [...element.querySelectorAll('[role="tab"]')];
      const lowest = Math.max(...names.map((tab) => tab.getBoundingClientRect().bottom));
      return {
        names: names.filter((tab) => tab.getBoundingClientRect().bottom > lowest - 1).map(word),
        question: word(buttons.find((button) => button.textContent!.includes('Question'))!),
        close: middle(buttons.find((button) => button.getAttribute('aria-label') === 'Close issue drawer')!.querySelector('svg')!.getBoundingClientRect()),
        heights: buttons.map((button) => button.getBoundingClientRect().height),
        below: element.getBoundingClientRect().bottom - element.querySelector('[data-testid="drawer-tab-active-underline"]')!.getBoundingClientRect().bottom,
      };
    });
    expect(found.names.length).toBeGreaterThan(0);
    for (const name of found.names) {
      expect(Math.abs(found.question - name), `Question at ${found.question}, a name at ${name}`).toBeLessThanOrEqual(1);
      expect(Math.abs(found.close - name), `the ✕ at ${found.close}, a name at ${name}`).toBeLessThanOrEqual(1);
    }
    // Between the two is only the line below the row.
    expect(found.below).toBeLessThanOrEqual(1.5);
    expect(found.heights).toHaveLength(2);
    if (width === 390) for (const height of found.heights) expect(height).toBeGreaterThanOrEqual(44);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures, ${theme}: a short question at 1440 px, and a long one at 1100 px`, async ({ page }) => {
    const save = (name: string) => picture(page, `${name}-${theme}`, PICTURES, 'PAN_8265_WRITE');
    for (const size of SIZES) {
      await open(page, size, { width: 1440, theme, questions: SHORT_QUESTION, tab: 'session' });
      await loaded(page, size, 'Conversation');
      await save(`${size}-short-1440`);
      await open(page, size, { width: 1100, theme, tab: 'session' });
      await loaded(page, size, 'Conversation');
      await save(`${size}-long-top-1100`);
      await endOfConversation(page, size);
      await expect(questionButton(page, size)).toBeVisible();
      await save(`${size}-long-end-1100`);
    }
  });
}

type Boxes = Record<string, Record<string, number[]>>;

/** Left, top, width and height of each part of the issue, on the Conversation tab. */
const boxesOf = (page: Page, size: Size) => issue(page, size).evaluate((root) => {
  const parts: Record<string, Element | null> = {
    header: root.querySelector('[data-section="Header bar"]'),
    steps: root.querySelector('[data-section="PhaseTimeline"]'),
    band: root.querySelector('[data-testid="issue-top-band"]'),
    row: root.querySelector('[data-section="DrawerTabs"]'),
    body: root.querySelector('[data-section="Detail Tabs"] + div'),
    transcript: root.querySelector('[data-testid="messages-timeline-scroll"]'),
    input: root.querySelector('[data-section="Detail Tabs"] + div [contenteditable="true"]'),
  };
  for (const tab of root.querySelectorAll('[role="tab"][data-testid]')) parts[tab.getAttribute('data-testid')!] = tab;
  return Object.fromEntries(Object.entries(parts).map(([name, part]) => {
    if (!part) throw new Error(`no ${name}`);
    const { x, y, width, height } = part.getBoundingClientRect();
    return [name, [x, y, width, height].map((value) => Math.round(value * 100) / 100)];
  }));
});

if (process.env['PAN_8265_BOXES']) {
  test('places and sizes', async ({ page }) => {
    test.setTimeout(600_000);
    const boxes: Boxes = {};
    for (const size of SIZES) {
      for (const width of WIDTHS) {
        for (const asking of [false, true]) {
          await open(page, size, { width, asking, questions: SHORT_QUESTION, tab: 'session' });
          await loaded(page, size, 'Conversation');
          await page.evaluate(() => document.fonts.ready);
          boxes[`${size} ${width} ${asking ? 'short question' : 'no question'}`] = await boxesOf(page, size);
        }
      }
    }
    if (process.env['PAN_8265_BOXES'] === 'main') {
      mkdirSync(path.dirname(BOXES), { recursive: true });
      writeFileSync(BOXES, `${JSON.stringify(boxes, null, 1).replace(/\[\s+([^\]]+?)\s+\]/g, (_, list: string) => `[${list.replace(/\s+/g, ' ')}]`)}\n`);
      return;
    }
    const main = JSON.parse(readFileSync(BOXES, 'utf8')) as Boxes;
    const moved = Object.entries(main).flatMap(([name, parts]) => Object.entries(parts)
      .filter(([part, box]) => box.some((value, index) => Math.abs(value - (boxes[name]?.[part]?.[index] ?? Number.NaN)) <= 1 === false))
      .map(([part, box]) => `${name}, ${part}: ${box.join(' ')} is now ${boxes[name]?.[part]?.join(' ')}`));
    expect(moved).toEqual([]);
    expect(Object.keys(boxes)).toEqual(Object.keys(main));
  });
}
