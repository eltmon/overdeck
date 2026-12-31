/**
 * A conversation on the phone (PAN-8340): one bar of at most 56 px, nothing wider than the screen, text fields
 * that iOS does not zoom, and every entry of the "⋯" sheet within reach of a finger.
 */
import { expect, test, type Page } from '@playwright/test';

import { newPhone, open, servePhoneScreens, stopPhoneScreens } from './fixtures/phone-screens';
import { WIDE_LAST_ANSWER, WIDE_URL, wideApi } from './fixtures/phone-wide-conversation';

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await servePhoneScreens();
});

test.afterAll(stopPhoneScreens);

const LARGE_TEXT = 'html { font-size: 32px !important; }';
const CLAUDE_SKILLS = { '/api/conversations/conv-2/skills': { harness: 'claude-code', running: true, effective: { skills: [], packs: [], count: 14, harness: 'claude-code', running: true, appliesSkills: true, liveKnown: true, changeTarget: null } } };

async function openWide(page: Page, large = false): Promise<void> {
  await open(page, WIDE_URL);
  if (large) await page.addStyleTag({ content: LARGE_TEXT });
  await expect(page.getByText(WIDE_LAST_ANSWER)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Bash/ }).or(page.getByText('Bash', { exact: true })).first()).toBeVisible();
}

/** What is wider than its box or ends right of the screen. Only a box for code, a table or tool output may scroll sideways. */
function tooWide(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const OWN_SCROLL = 'table, pre, [class*="shikiOutput"]';
    const problems: string[] = [];
    const nameOf = (el: Element) => `${el.tagName.toLowerCase()} ${el.getAttribute('aria-label') ?? el.getAttribute('class')?.slice(0, 60) ?? ''}`;
    const boxes: Array<[string, Element | null]> = [
      ['the document', document.documentElement], ['main', document.querySelector('main')],
      ['the panel', document.querySelector('.phone-conversation-panel')], ['the message list', document.querySelector('[class*="messagesTimeline"]')],
    ];
    for (const [name, box] of boxes) {
      if (!box) problems.push(`${name} is missing`);
      else if (box.scrollWidth > box.clientWidth) problems.push(`${name} pans: ${box.scrollWidth} in ${box.clientWidth}`);
    }
    // A cut-off part would hide from the check above.
    const overflow = getComputedStyle(document.querySelector('.phone-conversation-panel')!).overflowX;
    if (overflow === 'hidden' || overflow === 'clip') problems.push(`the panel has overflow-x: ${overflow}`);
    for (const el of document.querySelectorAll('.phone-conversation *, [role="dialog"], [role="dialog"] *')) {
      const box = el.getBoundingClientRect();
      if (box.width <= 1 || box.right <= window.innerWidth + 0.5 || el.parentElement!.closest(OWN_SCROLL)) continue;
      problems.push(`${nameOf(el)} ends at ${Math.round(box.right)}`);
    }
    return problems;
  });
}

async function openSheet(page: Page) {
  await page.getByRole('button', { name: /^More conversation actions/ }).tap();
  const sheet = page.getByRole('dialog', { name: 'This conversation' });
  await expect(sheet).toBeVisible();
  // The sheet's step in the history comes after the current task.
  await page.waitForFunction(() => (window.history.state as { phoneSheet?: number } | null)?.phoneSheet);
  return sheet;
}

for (const width of [360, 390, 402]) {
  test(`one bar, and nothing is wider than the screen: ${width} px`, async ({ browser }) => {
    for (const large of [false, true]) {
      const { context, page } = await newPhone(browser, { viewport: { width, height: 844 } }, wideApi());
      const text = large ? '200% text' : 'normal text';
      try {
        await openWide(page, large);
        expect(await tooWide(page), text).toEqual([]);
        // The table and the code scroll in their own boxes.
        expect(await page.evaluate(() => ['table', '[class*="shikiOutput"]'].map((box) => {
          const el = document.querySelector(`.phone-conversation ${box}`)!;
          return el.scrollWidth > el.clientWidth;
        })), text).toEqual([true, true]);
        if (!large) {
          expect((await page.locator('.phone-conversation header').boundingBox())!.height).toBeLessThanOrEqual(56);
          await page.getByRole('button', { name: 'Dismiss' }).tap(); // The note about new answers.
          await expect.poll(async () => (await page.locator('[class*="messagesTimeline"]').first().boundingBox())!.y).toBeLessThanOrEqual(56);
        }
        await openSheet(page);
        expect(await tooWide(page), `${text}, the sheet`).toEqual([]);
        await page.getByRole('menuitemcheckbox', { name: /^About/ }).tap();
        await expect(page.getByRole('dialog', { name: 'About this conversation' })).toBeVisible();
        expect(await tooWide(page), `${text}, About`).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });
}

test('nothing is wider than the screen while the keyboard is open', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, wideApi());
  try {
    await openWide(page);
    await page.locator('[data-composer-editor] [contenteditable="true"]').tap();
    await page.evaluate(() => document.documentElement.style.setProperty('--app-height', '480px'));
    await expect(page.locator('.phone-conversation')).toHaveAttribute('data-short', 'true');
    expect(await tooWide(page)).toEqual([]);
    expect((await page.locator('.phone-conversation header').boundingBox())!.y).toBe(0);
  } finally {
    await context.close();
  }
});

test('a subagent takes no width, and "Subagents" opens the list of agents', async ({ browser }) => {
  const ends: Record<string, number>[] = [];
  for (const subagent of [false, true]) {
    const { context, page } = await newPhone(browser, {}, wideApi({ subagent }));
    try {
      await openWide(page);
      const card = await page.getByText('Bash', { exact: true }).first().evaluate((el) => {
        let box = el;
        while (getComputedStyle(box).borderRightWidth === '0px') box = box.parentElement!;
        return box.getBoundingClientRect().right;
      });
      await page.mouse.move(180, 400);
      await page.mouse.wheel(0, -600);
      const right = async (locator: ReturnType<Page['locator']>) => {
        await expect(locator).toBeVisible();
        const box = (await locator.boundingBox())!;
        return Math.round(box.x + box.width);
      };
      ends.push({
        card: Math.round(card),
        bottom: await right(page.getByRole('button', { name: /Bottom/ })),
        composer: await right(page.getByTestId('composer-resize-frame')),
      });
      if (subagent) {
        await (await openSheet(page)).getByRole('menuitem', { name: /^Subagents/ }).tap();
        const list = page.getByRole('complementary', { name: 'Conversation agents' });
        await expect(list).toContainText('Find every reader of the invoices');
        expect(await tooWide(page)).toEqual([]);
        await list.getByRole('button', { name: 'Collapse agents rail' }).tap();
        await expect(list).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  }
  expect(ends[1]).toEqual(ends[0]);
});

test('the text of every field is at least 16 px, so that iOS does not zoom', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, { ...wideApi(), ...CLAUDE_SKILLS });
  const sizes = () => page.evaluate(() => [...document.querySelectorAll('.phone-conversation :is(input, textarea, select, [contenteditable], [class*="composerPlaceholder"]), [role="dialog"] :is(input, textarea, select)')]
    .map((el) => ({ field: el.getAttribute('aria-label') ?? el.getAttribute('class')?.slice(0, 40) ?? el.tagName, size: parseFloat(getComputedStyle(el).fontSize) })));
  try {
    await openWide(page);
    const sheet = await openSheet(page);
    await sheet.getByRole('button', { name: 'Rename' }).tap();
    await sheet.getByRole('menuitem', { name: /^Link pull request/ }).tap();
    const all = await sizes();
    expect(all.map(({ field }) => field)).toEqual(expect.arrayContaining(['Title of the conversation', 'Pull request URL or #42']));
    expect(all.length).toBeGreaterThanOrEqual(5);
    expect(all.filter(({ size }) => size < 16)).toEqual([]);
    // A dialog that opens over the conversation has the same rule.
    await sheet.getByRole('button', { name: /^Skills/ }).tap();
    await expect(page.getByPlaceholder(/^Search skills/)).toBeVisible();
    expect((await sizes()).filter(({ size }) => size < 16)).toEqual([]);
  } finally {
    await context.close();
  }
});

test('a finger reaches every entry of the "⋯" sheet, and Back closes only the sheet', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, { ...wideApi(), ...CLAUDE_SKILLS });
  try {
    await openWide(page);
    const address = page.url();
    let sheet = await openSheet(page);
    const rows = [/^My questions/, /^Skills/, 'Rename', /^Browser/, /^PAN-90001/, /^alpha/i, /^Usage/];
    const entries = [
      /^About this conversation/, /^Bookmarks/, /^Subagents/, /^(Show|Hide) tool calls/, /^Copy conversation id/, 'Copy link', 'Open in new window', 'Open in Work',
      'Delivery metrics', /^Full diff/, /^Project team/, 'Favorite', 'Regenerate title', /^Link pull request/, /^Pull requests/, /^Link to ticket/, /^Connect to a chat space/,
      /^Ask a bot/, /^Skills…/, 'Export transcript', /^Continue on another device/, /^Share this conversation/, 'Archive conversation', 'Stop the agent',
    ];
    for (const target of [
      ...rows.map((name) => sheet.getByRole('button', { name })),
      sheet.getByRole('radio', { name: 'Conversation' }),
      ...entries.map((name) => sheet.getByRole('menuitem', { name }).or(sheet.getByRole('menuitemcheckbox', { name }))),
      sheet.getByRole('combobox', { name: 'Message delivery method' }),
    ]) {
      await target.tap({ trial: true });
      expect((await target.boundingBox())!.height, await target.innerText()).toBeGreaterThanOrEqual(48);
    }
    await expect(sheet.getByRole('radio', { name: /^Terminal/ })).toBeDisabled();

    await page.goBack();
    await expect(sheet).toHaveCount(0);
    expect(page.url()).toBe(address);
    await expect(page.getByText(WIDE_LAST_ANSWER)).toBeVisible();

    for (const [entry, opened] of [
      [/^My questions/, page.getByRole('dialog', { name: 'My questions' })],
      [/^Skills/, page.getByRole('dialog', { name: /skills/i })],
    ] as const) {
      sheet = await openSheet(page);
      await sheet.getByRole('button', { name: entry }).tap();
      await expect(opened).toBeVisible();
      await expect(sheet).toHaveCount(0);
      expect(await tooWide(page), String(entry)).toEqual([]);
      await page.screenshot({ path: `test-results/pan-8340/opened-${String(entry).replace(/\W+/g, '')}.png` });
      await page.keyboard.press('Escape');
      await expect(opened).toHaveCount(0);
    }
    expect(page.url()).toBe(address);
  } finally {
    await context.close();
  }
});

test('the handoff target opens although the sheet steps back in the history', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, wideApi({ row: { handoffTargetConvId: 9 } }));
  try {
    await openWide(page);
    await (await openSheet(page)).getByRole('menuitem', { name: 'Open handoff target' }).tap();
    await expect(page).toHaveURL(/\/m\?conversation=9$/);
    await page.goBack();
    await expect(page.getByText(WIDE_LAST_ANSWER)).toBeVisible();
  } finally {
    await context.close();
  }
});

test('pictures of the acceptance page', async ({ browser }) => {
  for (const [name, colorScheme, large] of [['light', 'light', false], ['dark', 'dark', false], ['text-200', 'light', true]] as const) {
    const { context, page } = await newPhone(browser, { colorScheme, deviceScaleFactor: 2 }, wideApi());
    try {
      await openWide(page, large);
      await page.screenshot({ path: `test-results/pan-8340/${name}.png` });
    } finally {
      await context.close();
    }
  }
});
