/**
 * PAN-8537: a person answers a question in the simple conversation. Every page shows the question and what they
 * answered, never the message that Overdeck writes for the AI.
 *
 * An isolated dashboard on a new home with the stand-in programs of `fixtures/stand-in-accounts.ts`; no real account
 * takes part. `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { expect, test, type Locator } from '@playwright/test';
import { startThingDashboard, talk, type ThingDashboard } from './fixtures/simple-thing.js';

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const ASKED = 'Which color has the sky?';

test.setTimeout(240_000);

let dashboard: ThingDashboard | undefined;
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = undefined;
});

async function showsTheAnswerOnly(place: Locator): Promise<void> {
  await expect(place.getByText(ASKED, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(place.getByText('Black', { exact: true }).first()).toBeVisible();
  await expect(place).not.toContainText('Operator');
  await expect(place).not.toContainText('answered the pending question');
}

test('an answered question reads as the question and the answer, in the simple and in the full conversation', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8537');
  const { accounts } = dashboard;
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, 'A game, but ask me first');
  await talk(page).getByRole('button', { name: /Black/ }).click({ timeout: 60_000 });
  await talk(page).getByRole('button', { name: /^Send/ }).first().click();
  await expect(talk(page).getByText('Done.', { exact: true })).toBeVisible({ timeout: 60_000 });

  // The AI still gets the whole message.
  expect(accounts.messages('claude').at(-1)).toContain(`Operator answered the pending question:\n\nQ: ${ASKED}\nA: Black`);
  await showsTheAnswerOnly(talk(page));
  await expect(page.locator('body')).not.toContainText('Operator');
  const address = new URL(page.url()).pathname;

  await page.setViewportSize(PHONE);
  await showsTheAnswerOnly(talk(page));

  await page.setViewportSize(DESKTOP);
  await page.getByRole('button', { name: 'Show everything' }).click();
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
  await showsTheAnswerOnly(page.locator('[data-conversation-panel]').first());

  const id = decodeURIComponent(address.split('/').at(-1)!);
  const phone = await (await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true })).newPage();
  await phone.goto(`${dashboard.baseUrl}/m?conversation=${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' });
  await showsTheAnswerOnly(phone.locator('[data-conversation-panel]').first());
});
