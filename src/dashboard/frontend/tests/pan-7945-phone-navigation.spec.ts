/**
 * PAN-7945 — the phone's tabs with the browser's own history: what Back restores, and links that reach a
 * phone that is closed or running. The theme, contrast and 320 px checks of the same screens are in
 * `pan-7942-phone-themes.spec.ts`.
 */
import { expect, test, type Page } from '@playwright/test';

import { conversation, newPhone, open, servePhoneScreens, stopPhoneScreens } from './fixtures/phone-screens';

// The chat with messages in the fixture is number 2; it stands in the middle of the list.
const CHATS = [...Array.from({ length: 30 }, (_, i) => i + 3), 2, ...Array.from({ length: 30 }, (_, i) => i + 40)].map((id) => conversation(id, `Chat number ${id}`));
// The fixture waits for the title of the first one.
const API = { '/api/conversations': [conversation(1, 'Phone visual pass'), ...CHATS] };

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await servePhoneScreens();
});

test.afterAll(stopPhoneScreens);

const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Phone sections' }).getByRole('button', { name });
const scrollTop = (page: Page) => page.locator('main').evaluate((main) => main.scrollTop);
const address = (page: Page) => new URL(page.url()).pathname + new URL(page.url()).search;

/** Scrolls the chat list as a finger does and opens a chat in the middle of it. */
async function openChatFromTheMiddle(page: Page): Promise<number> {
  await open(page, '/m?tab=conversations');
  await expect(page.getByText('Chat number 2', { exact: true })).toBeAttached();
  await page.getByText('Chat number 2', { exact: true }).scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const top = await scrollTop(page);
  expect(top, 'the list is long enough to scroll').toBeGreaterThan(300);
  await page.getByText('Chat number 2', { exact: true }).tap();
  await expect.poll(() => address(page)).toMatch(/conversation=/);
  return top;
}

const focusedRow = (page: Page) => page.locator('main').evaluate(() => document.activeElement?.closest('[data-conversation-name]')?.getAttribute('data-conversation-name') ?? null);

for (const how of ['the Back button of the page', 'the Back of the phone']) {
  test(`${how} returns to the same row of the chat list, with the focus on it`, async ({ browser }) => {
    const { context, page } = await newPhone(browser, {}, API);
    try {
      const top = await openChatFromTheMiddle(page);
      if (how.startsWith('the Back button')) await page.getByRole('button', { name: 'Back', exact: true }).tap();
      else await page.evaluate(() => history.back());
      await expect.poll(() => address(page)).toBe('/m?tab=conversations');
      await expect.poll(() => scrollTop(page)).toBeCloseTo(top, -1);
      await expect.poll(() => focusedRow(page)).toBe('conv-2');
      await expect(tab(page, 'Chats')).toHaveAttribute('aria-current', 'page');
    } finally {
      await context.close();
    }
  });
}

test('a link that reaches the running phone opens its target, and Back returns to the row', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, API);
  try {
    const top = await openChatFromTheMiddle(page);
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect.poll(() => scrollTop(page)).toBeCloseTo(top, -1);
    // The phone app and the service worker load the address in the same window.
    await open(page, '/m/pipeline?issue=PAN-90001');
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect.poll(() => address(page)).toBe('/m?tab=conversations');
    await expect.poll(() => scrollTop(page)).toBeCloseTo(top, -1);
    await expect.poll(() => focusedRow(page)).toBe('conv-2');
  } finally {
    await context.close();
  }
});

test('a link that starts the phone goes up to its list, then to its tab', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, API);
  try {
    await open(page, '/m/pipeline?issue=PAN-90001');
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect.poll(() => address(page)).toBe('/m/pipeline');
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect.poll(() => address(page)).toBe('/m?tab=projects');
    await expect(tab(page, 'Projects')).toHaveAttribute('aria-current', 'page');
  } finally {
    await context.close();
  }
});

test('a finger that scrolls while the list still loads keeps its own position', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, API);
  try {
    await openChatFromTheMiddle(page);
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(300);
    await page.mouse.move(200, 400);
    await page.mouse.wheel(0, -10_000);
    await expect.poll(() => scrollTop(page)).toBe(0);
    // Every later change of the list would bring the old position back, if anything still did.
    await page.evaluate(() => {
      const list = document.querySelector('main')!;
      list.append(document.createElement('div'));
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    expect(await scrollTop(page)).toBe(0);
  } finally {
    await context.close();
  }
});

test('a new conversation from Home opens, and Back returns to Home without the sheet', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, API);
  try {
    await page.route('**/api/conversations', (route) => (route.request().method() === 'POST' ? route.fulfill({ json: conversation(2, 'Chat number 2') }) : route.fallback()));
    await open(page, '/m?tab=home');
    await page.getByRole('button', { name: 'New conversation' }).tap();
    await page.getByRole('dialog', { name: 'New conversation' }).getByRole('button', { name: 'alpha' }).tap();
    await expect.poll(() => address(page)).toBe('/m?conversation=2');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The Back of the phone, once: the entry of the sheet costs no step of its own.
    await page.evaluate(() => history.back());
    await expect.poll(() => address(page)).toBe('/m?tab=home');
    await expect(page.getByRole('heading', { name: 'Your work' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('the queues, a recent chat and a new conversation are on the first screen of Home', async ({ browser }) => {
  const { context, page } = await newPhone(browser, {}, API);
  try {
    await open(page, '/m?tab=home');
    for (const name of [/^Needs you/, /^To approve/, /^Phone visual pass/, /^New conversation/]) {
      await expect(page.getByRole('button', { name })).toBeInViewport({ ratio: 0.9 });
    }
    await page.screenshot({ path: 'test-results/pan-7945/home.png' });
    for (const screen of ['/m?tab=projects', '/m?tab=projects&project=alpha', '/m?tab=tools', '/m?conversation=conv-2']) {
      await open(page, screen);
      if (screen.includes('conversation')) await page.getByRole('button', { name: 'More conversation actions' }).tap();
      await page.screenshot({ path: `test-results/pan-7945/${screen.replace(/\W+/g, '-')}.png` });
    }
  } finally {
    await context.close();
  }
});
