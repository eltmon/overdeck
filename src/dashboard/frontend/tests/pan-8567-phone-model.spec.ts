/**
 * The model of a conversation in the phone app (PAN-8567) at 390 px, light and dark: the button in the message
 * box, the row in the "⋯" sheet, the view of a started chat, the list and the last question. Nothing ends right
 * of the screen, and a finger reaches every control.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

import { newPhone, open, servePhoneScreens, stopPhoneScreens } from './fixtures/phone-screens';
import { WIDE_LAST_ANSWER, WIDE_URL, wideApi } from './fixtures/phone-wide-conversation';

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await servePhoneScreens();
});

test.afterAll(stopPhoneScreens);

const NO_ACCESS = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';

const MODELS = {
  '/api/settings/available-models': {
    anthropic: [
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6 (1M context)', costPer1MTokens: 12 },
      { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6 (1M context)', costPer1MTokens: 6 },
    ],
    openai: [{ id: 'gpt-6.2', name: 'GPT-6.2', costPer1MTokens: 9 }, { id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 5 }],
    custom: [{ id: 'custom:office/a-model-with-a-very-long-name-that-needs-two-lines', name: 'a-model-with-a-very-long-name-that-needs-two-lines', costPer1MTokens: null }],
    // PAN-8570: a model the saved key cannot use stays in the list, with its reason.
    xai: [{ id: 'grok-5-beta', name: 'Grok 5 (beta) (576K context)', costPer1MTokens: 2, harness: 'pi' }],
  },
  '/api/settings/openrouter/models': { models: [], favorites: [] },
  '/api/settings/model-access': { unavailable: { 'grok-5-beta': NO_ACCESS } },
};

async function openApp(browser: Parameters<typeof newPhone>[0], colorScheme: 'light' | 'dark', row: Record<string, unknown> = {}) {
  const phone = await newPhone(browser, { colorScheme, deviceScaleFactor: 2 }, { ...wideApi({ row }), ...MODELS });
  // In the app its shell sets the theme, not the page, and there is no shell here.
  await phone.page.addInitScript((theme) => {
    (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
    localStorage.setItem('overdeck.ui.theme', theme);
  }, colorScheme);
  await open(phone.page, WIDE_URL);
  expect(await phone.page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark');
  await expect(phone.page.getByText(WIDE_LAST_ANSWER)).toBeVisible();
  return phone;
}

/** What ends right of the screen or pans sideways in `part`, and each control of it that is lower than 44 px. */
async function faults(page: Page, part: Locator): Promise<string[]> {
  const width = page.viewportSize()!.width;
  return part.evaluate((root, screen) => {
    const problems: string[] = [];
    const nameOf = (el: Element) => el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 40) ?? el.tagName;
    if (root.scrollWidth > root.clientWidth) problems.push(`it pans: ${root.scrollWidth} in ${root.clientWidth}`);
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const box = el.getBoundingClientRect();
      if (box.width > 1 && box.right > screen + 0.5) problems.push(`${nameOf(el)} ends at ${Math.round(box.right)}`);
    }
    for (const el of root.querySelectorAll('button, textarea, select, input')) {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.height < 44) problems.push(`${nameOf(el)} is ${Math.round(box.height)} px high`);
    }
    return problems;
  }, width);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the model is shown and another one can be chosen: ${colorScheme}`, async ({ browser }) => {
    const { context, page } = await openApp(browser, colorScheme);
    const picture = (name: string) => page.screenshot({ path: `test-results/pan-8567/pan-8567-${name}-${colorScheme}.png` });
    try {
      const box = page.getByTestId('composer-toolbar-container');
      const button = page.getByRole('button', { name: 'Model Opus 5.6, program Claude Code' });
      await expect(button).toBeVisible();
      expect(await faults(page, box)).toEqual([]);
      // In the row of the other buttons, not in a row of its own.
      const send = box.getByTitle('Send message (Enter)');
      expect(Math.round((await button.boundingBox())!.y)).toBe(Math.round((await send.boundingBox())!.y));
      await picture('message-box');

      await page.getByRole('button', { name: /^More conversation actions/ }).tap();
      const menu = page.getByRole('dialog', { name: 'This conversation' });
      await expect(menu.getByRole('button', { name: /^Model/ })).toContainText('Opus 5.6 · Claude Code');
      expect(await faults(page, menu)).toEqual([]);
      await picture('sheet');

      await menu.getByRole('button', { name: /^Model/ }).tap();
      const view = page.getByRole('dialog', { name: 'Model' });
      await expect(view.getByText('The model is fixed once a conversation starts.')).toBeVisible();
      expect(await faults(page, view)).toEqual([]);
      await picture('view');

      await view.getByRole('button', { name: 'Continue with another model' }).tap();
      await expect(view.getByRole('button', { name: /^GPT-6\.2/ })).toBeVisible();
      expect(await faults(page, view)).toEqual([]);
      const noAccess = view.getByRole('button', { name: /^Grok 5 \(beta\)/ });
      await expect(noAccess).toContainText(NO_ACCESS);
      await expect(noAccess).toHaveAttribute('aria-disabled', 'true');
      // Forced, because Playwright waits for an `aria-disabled` row to be enabled.
      await noAccess.tap({ force: true });
      await expect(view.getByRole('textbox', { name: /^What should it do next/ })).toHaveCount(0);
      await picture('list');

      await view.getByRole('button', { name: /^a-model-with-a-very-long-name/ }).tap();
      await expect(view.getByRole('textbox', { name: /^What should it do next/ })).toBeVisible();
      expect(await faults(page, view)).toEqual([]);
      await picture('confirm');
    } finally {
      await context.close();
    }
  });
}

test('a long name of a model ends in an ellipsis and keeps the buttons in one row', async ({ browser }) => {
  const { context, page } = await openApp(browser, 'light', { model: 'custom:office/a-model-with-a-very-long-name-that-needs-two-lines' });
  try {
    const box = page.getByTestId('composer-toolbar-container');
    const button = box.getByRole('button', { name: /^Model / });
    expect(await faults(page, box)).toEqual([]);
    expect(Math.round((await button.boundingBox())!.y)).toBe(Math.round((await box.getByTitle('Send message (Enter)').boundingBox())!.y));
    expect(await button.locator('.truncate').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  } finally {
    await context.close();
  }
});

test('the new conversation opens although the sheet steps back in the history', async ({ browser }) => {
  const { context, page } = await openApp(browser, 'light');
  const bodies: unknown[] = [];
  await page.route('**/api/conversations/conv-2/summary-fork', (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { conversation: { id: 9, name: 'conv-9' } } });
  });
  try {
    await page.getByRole('button', { name: /^Model Opus/ }).tap();
    const view = page.getByRole('dialog', { name: 'Model' });
    // The sheet's step in the history comes after the current task.
    await page.waitForFunction(() => (window.history.state as { phoneSheet?: number } | null)?.phoneSheet);
    await view.getByRole('button', { name: 'Continue with another model' }).tap();
    await view.getByRole('button', { name: /^GPT-6\.2/ }).tap();
    await view.getByRole('button', { name: 'Continue with GPT-6.2' }).tap();
    await expect(page).toHaveURL(/\/m\?conversation=9$/);
    await expect(view).toHaveCount(0);
    expect(bodies).toEqual([expect.objectContaining({ model: 'gpt-6.2', forkMode: 'handoff' })]);
    await page.goBack();
    await expect(page.getByText(WIDE_LAST_ANSWER)).toBeVisible();
  } finally {
    await context.close();
  }
});
