/**
 * The message box in the project Home header band, in a real browser
 * (PAN-6899 WI-9): what its keys send, the hand-off to Start an issue, a failed
 * creation, and the layout at every pane width from 300 to 1300 px. The last
 * four tests take the PR screenshots.
 *
 * Runs against an isolated dashboard; `npm run build` first. To save the
 * screenshots:
 *
 *   cd src/dashboard/frontend && HOME_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-6899 \
 *     npx playwright test tests/pan-6899-home-message-box.spec.ts -g png
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, PROJECT_KEY, openSeededHome, type HomeSeed } from './fixtures/project-home.js';
import { boxesInOneFrame } from './fixtures/one-frame-boxes.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would let the width sweep pass on broken code.
test.use({ viewport: { width: 1440, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const ISSUES = [
  { id: 'PAN-203', title: 'Slack bot: reply in threads', state: 'working' },
  { id: 'PAN-202', title: 'Slack bot: send a daily digest of merged pull requests', state: 'backlog' },
  { id: 'PAN-201', title: 'Slack bot: install from the settings page', state: 'planned' },
];

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const boxOf = (page: Page) => page.getByTestId('home-message-box');
const fieldOf = (page: Page) => boxOf(page).getByRole('textbox', { name: 'Start a conversation or an issue' });
const buttonOf = (page: Page, name = 'New conversation') => page.locator(HOME).getByRole('button', { name, exact: true });

/** Open Home and record every create. These routes are newer than the fixture's, so Playwright tries them first. */
async function openHome(page: Page, seed: Partial<HomeSeed> = {}, createStatus = 200) {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', issues: ISSUES, ...seed });
  const conversations: Array<Record<string, unknown>> = [];
  const agents: unknown[] = [];
  await page.route('**/api/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    conversations.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill(createStatus === 200
      ? { json: { id: 42, name: 'conv-new', title: 'New chat' } }
      : { status: createStatus, json: { error: 'The harness is not installed' } });
  });
  await page.route('**/api/projects/*/issue-tracker', (route) => route.fulfill({ json: { status: 'ready', tracker: 'github', issuesUrl: null } }));
  await page.route('**/api/agents', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    agents.push(route.request().postDataJSON());
    await route.fulfill({ json: { success: true } });
  });
  return { conversations, agents };
}

test('opens with the keyboard on an empty field and creates nothing yet', async ({ page }) => {
  const { conversations } = await openHome(page);
  await buttonOf(page).focus();
  await page.keyboard.press('Enter');
  await expect(fieldOf(page)).toBeFocused();
  await expect(fieldOf(page)).toHaveText('');
  expect(conversations).toEqual([]);
});

test('click, type, Enter creates one conversation with the text as its first message', async ({ page }) => {
  const { conversations } = await openHome(page);
  await buttonOf(page).click();
  await page.keyboard.type('Fix the login');
  await page.keyboard.press('Enter');
  await expect.poll(() => conversations.length).toBe(1);
  expect(conversations[0]).toMatchObject({ projectKey: PROJECT_KEY, message: 'Fix the login' });
  await expect(boxOf(page)).toHaveCount(0);
  expect(conversations).toHaveLength(1);
});

test('click, Enter creates one empty conversation', async ({ page }) => {
  const { conversations } = await openHome(page);
  await buttonOf(page).click();
  await page.keyboard.press('Enter');
  await expect.poll(() => conversations.length).toBe(1);
  expect(conversations[0]).toMatchObject({ projectKey: PROJECT_KEY });
  expect(conversations[0]).not.toHaveProperty('message');
});

test('part of a title finds a planned issue, and choosing it opens Start an issue without starting it', async ({ page }) => {
  const { conversations, agents } = await openHome(page);
  await buttonOf(page).click();
  await page.keyboard.type('slack');
  const rows = boxOf(page).getByRole('option');
  await expect(rows).toHaveText([/^Start a conversation: slack/, /^PAN-203.*Open$/, /^PAN-202.*Plan and start…$/, /^PAN-201.*Start…$/, 'Create "slack"']);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowDown');
  await expect(rows.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(boxOf(page).getByRole('button', { name: 'Start PAN-201…' })).toBeVisible();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'Start an issue' });
  await expect(dialog.getByRole('combobox', { name: 'Issue', exact: true })).toHaveValue('PAN-201');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(fieldOf(page)).toBeFocused();
  await expect(fieldOf(page)).toHaveText('slack');
  expect(agents).toEqual([]);
  expect(conversations).toEqual([]);
});

test('a click on the send button does what the highlighted row says', async ({ page }) => {
  const { conversations } = await openHome(page);
  await buttonOf(page).click();
  await page.keyboard.type('slack');
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowDown');
  await boxOf(page).getByRole('button', { name: 'Create issue…' }).click();
  await expect(page.getByRole('dialog', { name: 'Start an issue' }).getByRole('textbox', { name: 'Title' })).toHaveValue('slack');
  expect(conversations).toEqual([]);
});

test('Escape keeps the text as a draft', async ({ page }) => {
  await openHome(page);
  await buttonOf(page).click();
  await page.keyboard.type('Fix the login');
  await page.keyboard.press('Escape');
  await expect(boxOf(page)).toHaveCount(0);
  await expect(buttonOf(page, 'Continue draft')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(fieldOf(page)).toBeFocused();
  await expect(fieldOf(page)).toHaveText('Fix the login');
});

test('a failed creation shows its error inside the box and keeps the text', async ({ page }) => {
  const { conversations } = await openHome(page, {}, 500);
  await buttonOf(page).click();
  await page.keyboard.type('Fix the login');
  await page.keyboard.press('Enter');
  const alert = boxOf(page).getByRole('alert');
  await expect(alert).toHaveText('The harness is not installed');
  expect(conversations).toHaveLength(1);
  const [inner, outer] = [await alert.boundingBox(), await boxOf(page).boundingBox()];
  expect(inner!.y).toBeGreaterThan(outer!.y);
  expect(inner!.y + inner!.height).toBeLessThan(outer!.y + outer!.height);
  await expect(fieldOf(page)).toHaveText('Fix the login');

  await page.keyboard.press('Escape');
  await buttonOf(page, 'Continue draft').click();
  await expect(fieldOf(page)).toHaveText('Fix the login');
  await expect(boxOf(page).getByRole('alert')).toHaveCount(0);
});

test('the box pushes the page down, and its list covers the page', async ({ page }) => {
  await openHome(page);
  const home = page.locator(HOME);
  const facts = home.getByRole('group', { name: 'Project facts' });
  // Relative to Home: the delayed-updates banner moves all of Home down 35 px about 3 s after load (PAN-7031).
  const factsTop = async () => {
    const boxes = await boxesInOneFrame(page, { home, facts });
    return boxes.facts.y - boxes.home.y;
  };
  const before = await factsTop();
  await buttonOf(page).click();
  const opened = await boxesInOneFrame(page, { home, facts, box: boxOf(page) });
  const after = opened.facts.y - opened.home.y;
  // 18 px is the box's top margin.
  expect(Math.abs(after - before - opened.box.height - 18)).toBeLessThan(1);
  expect(opened.facts.y).toBeGreaterThanOrEqual(opened.box.y + opened.box.height);

  await page.keyboard.type('slack');
  await expect(boxOf(page).getByRole('listbox', { name: 'Suggestions' })).toBeVisible();
  expect(await factsTop()).toBe(after);
});

for (const theme of ['light', 'dark'] as const) {
  test(`the open box and its list fit every pane width from 300 to 1300 px (${theme})`, async ({ page }) => {
    await openHome(page, { theme });
    await buttonOf(page).click();
    await page.keyboard.type('slack');
    await page.keyboard.press('ArrowDown');
    await expect(boxOf(page).getByRole('option')).toHaveCount(5);
    const problems = await page.evaluate((selector) => {
      const home = document.querySelector<HTMLElement>(selector)!;
      const band = home.querySelector('header')!;
      const found: string[] = [];
      for (let width = 300; width <= 1300; width += 20) {
        home.style.width = `${width}px`;
        if (!band.querySelector('[role="listbox"]')) found.push(`${width}: the list is closed`);
        if (home.scrollWidth > home.clientWidth) found.push(`${width}: Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);
        const bandRight = band.getBoundingClientRect().right + 0.5;
        for (const el of band.querySelectorAll('*')) {
          if (el.getClientRects().length > 0 && el.getBoundingClientRect().right > bandRight) {
            found.push(`${width}: <${el.tagName.toLowerCase()}> "${el.textContent?.slice(0, 40)}" ends outside the band`);
          }
        }
      }
      return found;
    }, HOME);
    expect(problems).toEqual([]);
  });
}

const FRAMES: ReadonlyArray<{ viewport: number; pane: number } & Pick<HomeSeed, 'leftColumn' | 'activityFeed'>> = [
  { viewport: 900, leftColumn: 'collapsed', activityFeed: 'closed', pane: 848 },
  { viewport: 1700, leftColumn: 'open', activityFeed: 'open', pane: 978 },
];

for (const { viewport, pane, ...frame } of FRAMES) {
  for (const theme of ['light', 'dark'] as const) {
    const file = `box-${viewport}-${theme}.png`;
    test(file, async ({ page }) => {
      await page.setViewportSize({ width: viewport, height: 1000 });
      await openHome(page, { theme, ...frame });
      await expect.poll(() => page.locator(HOME).evaluate((el) => el.getBoundingClientRect().width)).toBe(pane);
      await buttonOf(page).click();
      await page.keyboard.type('slack');
      await page.keyboard.press('ArrowDown');
      await expect(boxOf(page).getByRole('option')).toHaveCount(5);
      const dir = process.env.HOME_SCREENSHOT_DIR;
      await page.screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file), animations: 'disabled' });
    });
  }
}
