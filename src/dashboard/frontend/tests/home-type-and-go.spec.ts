// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-4280 (WI-14, FR-1/FR-4/FR-5/FR-6) — browser coverage for "type and go":
 * a fresh profile stays in Simple mode across reloads, typing anywhere on the
 * page lands in the Home composer, and Enter starts a conversation with the
 * raw typed text and no project. Runs against a dashboard built from this
 * branch, in an isolated browser context per test (never a shared profile).
 */
import { test, expect } from '@playwright/test';

const BASE = process.env.OVERDECK_DASHBOARD_URL ?? 'http://127.0.0.1:3011';

test('fresh profile stays in simple mode across reloads', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-component="simple-home-page"]')).toBeVisible({ timeout: 15_000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-component="simple-home-page"]')).toBeVisible({ timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test('typing without clicking lands in the composer', async ({ page }) => {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const home = page.locator('[data-component="simple-home-page"]');
  await expect(home).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('h');
  await page.keyboard.press('e');
  await page.keyboard.press('l');
  await page.keyboard.press('l');
  await page.keyboard.press('o');

  // PAN-6032: the composer is a content-editable, so check its text.
  await expect(home.getByTestId('home-composer-input')).toHaveText('hello');
});

// PAN-6032 (FR-9): with focus on the page body, not the editor, a typed key
// still lands in the composer (the type-to-focus path, not autofocus).
test('typing after the composer loses focus lands in it', async ({ page }) => {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const home = page.locator('[data-component="simple-home-page"]');
  const input = home.getByTestId('home-composer-input');
  await expect(input).toBeVisible({ timeout: 15_000 });

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await page.keyboard.press('h');
  await page.keyboard.press('i');

  await expect(input).toHaveText('hi');
  await expect(input).toBeFocused();
});

test('Enter starts a conversation with the raw text and no project', async ({ page }) => {
  await page.route('**/api/registered-projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  let posted: { message?: string; projectKey?: string } | null = null;
  await page.route('**/api/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posted = route.request().postDataJSON() as typeof posted;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'type-and-go-e2e' }) });
  });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const home = page.locator('[data-component="simple-home-page"]');
  const input = home.getByTestId('home-composer-input');
  await expect(input).toBeVisible({ timeout: 15_000 });

  await input.fill('hello');
  await input.press('Enter');

  await page.waitForURL('**/conv/type-and-go-e2e**', { timeout: 15_000 });
  expect(posted, 'composer never POSTed /api/conversations').not.toBeNull();
  expect(posted!.message).toBe('hello');
  expect(posted!.projectKey).toBeUndefined();

  // PAN-6032 (FR-10): a successful send empties the composer and its draft.
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const reopened = page.locator('[data-component="simple-home-page"]').getByTestId('home-composer-input');
  await expect(reopened).toBeVisible({ timeout: 15_000 });
  await expect(reopened).toHaveText('');
});

// PAN-6032 (WI-11, NFR-3): at 390 px the chip takes its own toolbar row, the
// model picker drops its label, and every composer menu opens inside the viewport.
for (const mode of ['simple', 'advanced'] as const) test(`at 390 px every composer menu fits the viewport (${mode})`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript((m) => localStorage.setItem('overdeck:ui-mode', m), mode);
  const page = await context.newPage();
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const card = page.getByTestId('home-composer-card');
    await expect(card).toBeVisible({ timeout: 15_000 });

    const editorBox = (await page.getByTestId('home-composer-input').boundingBox())!;
    const chipBox = (await page.getByTestId('home-composer-project').boundingBox())!;
    expect(chipBox.y).toBeGreaterThanOrEqual(editorBox.y + editorBox.height);
    const modelLabel = page.getByTestId('home-composer-model').locator('[class*="pickerLabel"]');
    if (await modelLabel.count()) await expect(modelLabel).toBeHidden();

    const menus: Array<{ open: () => Promise<void>; menu: () => ReturnType<typeof page.locator> }> = [
      {
        open: () => page.getByTestId('home-composer-project').click(),
        menu: () => page.getByRole('menu', { name: 'Choose a project' }),
      },
      {
        open: () => page.getByTestId('home-composer-model').locator('[class*="pickerBtn"]').click(),
        menu: () => page.getByTestId('model-picker-dropdown'),
      },
      {
        open: () => card.getByRole('button', { name: /^Thinking:/ }).click(),
        menu: () => page.getByTestId('effort-picker-dropdown'),
      },
      {
        open: () => page.getByRole('button', { name: 'Other ways to send' }).click(),
        menu: () => page.getByRole('menu', { name: 'When you send' }),
      },
    ];
    for (const { open, menu } of menus) {
      await open();
      await expect(menu()).toBeVisible();
      const box = (await menu().boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      // Close with an outside click (the model picker does not close on Escape).
      await page.getByTestId('home-composer-hint').click({ position: { x: 2, y: 2 } });
      await expect(menu()).toBeHidden();
    }
  } finally {
    await context.close();
  }
});
