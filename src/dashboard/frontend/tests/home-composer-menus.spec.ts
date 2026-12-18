// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-6034 (WI-21, NFR-2): at 390 × 844 the Home composer's `$` skills menu,
 * `/` commands menu and Send mode menu each open inside the viewport, and the
 * page never scrolls sideways. Runs against a dashboard built from this
 * branch, in an isolated browser context (never a shared profile). The skill
 * list is stubbed so the `$` menu always has rows.
 */
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.OVERDECK_DASHBOARD_URL ?? 'http://127.0.0.1:3011';

const SKILLS = {
  skills: [
    { name: 'bug-fix', description: 'Systematic approach to investigating and fixing bugs', enabled: true, origin: 'personal' },
    { name: 'docx', description: 'Create and edit Word documents', enabled: true, origin: 'overdeck' },
    { name: 'pan-plan', description: 'Plan an issue before work starts', enabled: true, origin: 'overdeck' },
  ],
};

async function expectInsideViewport(page: Page, menu: ReturnType<Page['locator']>) {
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}

for (const mode of ['simple', 'advanced'] as const) test(`at 390 px the skills, commands and Send mode menus fit the viewport (${mode})`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript((m) => localStorage.setItem('overdeck:ui-mode', m), mode);
  const page = await context.newPage();
  await page.route('**/api/skills/overrides**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SKILLS) }));
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const input = page.getByTestId('home-composer-input');
    await expect(input).toBeVisible({ timeout: 15_000 });

    // Each trigger is retried: the editor can remount while the page connects.
    const openWith = async (char: string, name: string) => {
      const menu = page.getByRole('listbox', { name });
      await expect(async () => {
        await input.focus();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.press('Backspace');
        await input.pressSequentially(char);
        await expect(menu).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      await expectInsideViewport(page, menu);
      await page.keyboard.press('Escape');
    };
    await openWith('$', 'Skills');
    await openWith('/', 'Slash commands');

    // Send mode (shown for a harness whose new conversations can schedule)
    const sendMode = page.getByTestId('home-composer-send-mode').getByRole('button', { name: /^Send:/ });
    if (await sendMode.count()) {
      await sendMode.click();
      await expectInsideViewport(page, page.getByRole('menu', { name: 'Send' }));
    }
  } finally {
    await context.close();
  }
});
