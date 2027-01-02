/**
 * PAN-8568 — no field of the phone zooms the page: on every phone screen with a field, at a width of 360 px,
 * each input, textarea, select, editable field and the hint of the empty message box has text of at least
 * 16 px, at normal and at 200% text, and nothing pans sideways. iOS zooms the page into a field with smaller
 * text. The rule is in `components/mobile/phoneTokens.css`.
 */
import { expect, test, type Page } from '@playwright/test';

import { newPhone, open, servePhoneScreens, stopPhoneScreens } from './fixtures/phone-screens';

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await servePhoneScreens();
});

test.afterAll(stopPhoneScreens);

const LARGE_TEXT = 'html { font-size: 32px !important; }';
const FIELDS = 'input, textarea, select, [contenteditable], [class*="composerEditable"], [class*="composerPlaceholder"]';
const API = {
  // The browser's routes wait for the session.
  '/api/dashboard/session': { csrfToken: 'x' },
  '/api/browser/tabs': { tabs: [] },
  '/api/browser/profiles': { profiles: [{ id: 'default', name: 'Default' }], defaultProfileId: 'default' },
  '/api/managed-bots': { bots: [], canManage: true },
  // A new room offers a project only when there is one.
  '/api/managed-bots/rooms/candidates': { bots: [], people: [], projects: ['alpha'] },
};

interface Screen {
  url: string;
  /** What shows the screen's fields. */
  show?: (page: Page) => Promise<void>;
  /** The page holds at least this many fields, and they all show, so that no row passes empty. */
  fields: number;
  /** Fewer of them show: the search of the Bots side bar is in the page, and a phone does not show it there. */
  shows?: number;
  /** Fields that must be among them, by name. */
  named?: string[];
}

const SCREENS: Screen[] = [
  {
    url: '/m', fields: 2, named: ['Your answer', 'Your answer'],
    show: async (page) => {
      await page.getByRole('button', { name: 'Type an answer' }).tap();
      await page.getByText('Close the old issue?').tap();
    },
  },
  { url: '/m?tab=to-approve', fields: 1, show: (page) => page.getByRole('button', { name: 'Edit' }).tap() },
  { url: '/m/browser', fields: 2, named: ['Address', 'Profile'], show: (page) => page.getByRole('button', { name: 'New tab' }).first().tap() },
  { url: '/shell/browser-bar', fields: 1, named: ['Address'], show: (page) => page.getByRole('button', { name: /^Address: / }).tap() },
  { url: '/m/timelapse?project=alpha', fields: 1, named: ['Color by'] },
  { url: '/m/bots', fields: 1 },
  { url: '/m/bots?view=new-room', fields: 3 },
  { url: '/m/bots?view=import', fields: 3, shows: 2 },
  { url: '/m?conversation=conv-2', fields: 2, named: ['Message'] },
  { url: '/shell/pair', fields: 1 },
  { url: '/shell/web-pair', fields: 1 },
  // A sheet, which renders into <body>.
  { url: '/shell/primitives', fields: 1, named: ['Name'] },
];

/** Every field of the page with its computed text size, also a field that does not show. */
function fields(page: Page) {
  return page.evaluate((selector) => [...document.querySelectorAll<HTMLElement>(selector)].map((el) => {
    const label = (el as HTMLInputElement).labels?.[0]?.textContent;
    const hint = el.matches('[class*="composerPlaceholder"]');
    return {
      name: el.getAttribute('aria-label') ?? (label || (hint ? 'hint' : el.tagName.toLowerCase())),
      size: parseFloat(getComputedStyle(el).fontSize),
      shows: el.checkVisibility() && el.getBoundingClientRect().width > 0,
      messageBox: hint || el.matches('[class*="composerEditable"]'),
    };
  }), FIELDS);
}

/** The boxes that pan sideways. */
function panning(page: Page): Promise<string[]> {
  return page.evaluate(() => [['the document', document.documentElement] as const, ['main', document.querySelector('main')] as const]
    .flatMap(([name, box]) => (box && box.scrollWidth > box.clientWidth ? [`${name} pans: ${box.scrollWidth} in ${box.clientWidth}`] : [])));
}

for (const { url, show, fields: minimum, shows = minimum, named = [] } of SCREENS) {
  test(`the text of every field is at least 16 px: ${url}`, async ({ browser }) => {
    for (const large of [false, true]) {
      const text = large ? '200% text' : 'normal text';
      const { context, page } = await newPhone(browser, { viewport: { width: 360, height: 780 } }, API);
      try {
        await open(page, url);
        if (large) await page.addStyleTag({ content: LARGE_TEXT });
        await show?.(page);
        await expect.poll(async () => (await fields(page)).filter((field) => field.shows).length, { message: text }).toBeGreaterThanOrEqual(shows);
        await expect.poll(async () => (await fields(page)).length, { message: text }).toBeGreaterThanOrEqual(minimum);
        const all = await fields(page);
        const names = all.filter((field) => field.shows).map((field) => field.name);
        for (const name of named) expect(names.filter((found) => found === name).length, `${text}: ${name}`).toBeGreaterThanOrEqual(named.filter((other) => other === name).length);
        expect(all.filter((field) => field.size < 16), text).toEqual([]);
        expect(await panning(page), text).toEqual([]);
        const messageBox = all.filter((field) => field.messageBox);
        if (messageBox.length > 0) {
          expect(messageBox.map((field) => field.name), text).toContain('hint');
          expect(messageBox.map((field) => field.size), text).toEqual(messageBox.map(() => 16));
          // A box that is locked is not editable. Read at once, before the app writes the attribute again.
          expect(await page.locator('[class*="composerEditable"][contenteditable]').first().evaluate((el) => {
            el.setAttribute('contenteditable', 'false');
            return getComputedStyle(el).fontSize;
          }), `${text}, locked`).toBe('16px');
        }
      } finally {
        await context.close();
      }
    }
  });
}

test('a page without the class phone-page, such as the desktop, keeps its field sizes', async ({ browser }) => {
  const { context, page } = await newPhone(browser, { viewport: { width: 360, height: 780 } });
  try {
    await open(page, '/shell/web-pair');
    const field = page.getByLabel('Pairing link');
    await expect(field).toHaveCSS('font-size', '16px');
    await page.evaluate(() => document.querySelector('.phone-page')!.classList.remove('phone-page'));
    await expect(field).toHaveCSS('font-size', '14px');
  } finally {
    await context.close();
  }
});
