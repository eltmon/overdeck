/**
 * PAN-8272: in Rosewood a question card and every other tinted part have the corners of a card, and a badge stays a
 * pill. The rule that rounds `badge-bg-*` reaches both, so Rosewood gives it the card radius and not 999px. The other
 * themes keep the corners that they had.
 *
 * On an isolated dashboard with the seed of PAN-8027, in the browser context of the test. `npm run build` first. With
 * PAN_8272_WRITE=1 the pictures go to docs/screenshots/pan-8272/.
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedIssuePlaces, usageHome } from './fixtures/issue-places.js';
import { minutesAgo, type SeededIssue } from './fixtures/simple-issue.js';
import { setLook } from './fixtures/theme-pages.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8272');
const PR = { url: 'https://github.com/acme/overdeck/pull/901', number: 901, state: 'open', reviewState: 'none', checks: 'green', mergeable: true };
/** The corners of the question card on main. */
const OTHER_THEMES = { ledger: 6, broadsheet: 4, blueprint: 4, graphite: 2, iris: 6, kelp: 5, kiln: 2 };
const WIDTHS = [390, 1100] as const;
/** High enough that a picture has the whole card. */
const HEIGHT = 1400;

type Length = 'long' | 'short';

const OPTIONS: Record<Length, Array<{ label: string; description?: string }>> = {
  long: ['The last one', 'The first in the list', 'The newest', 'Ask every time'].map((label) => ({ label, description: 'It also says what happens to the projects that are open now, and what a restart changes for each of them.' })),
  short: [{ label: 'Yes' }, { label: 'No' }],
};

const asking = (length: Length): SeededIssue => ({
  id: 'PAN-101', title: 'Remember the last open project', issue: { state: 'in_progress', status: 'In Progress', hasPlan: true },
  agents: [{
    id: 'agent-pan-101', lastActivity: minutesAgo(4), hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: minutesAgo(3), questions: [{ question: 'Which project should open first?', context: 'Both are open now.', options: OPTIONS[length] }] },
  }],
  derived: { state: 'working', agentLive: true, attention: 'needs-you', pr: PR, branch: { name: 'feature/pan-101', pushed: true, aheadOfMain: 2 } } as SeededIssue['derived'],
});

let dashboard: IsolatedDashboard;
let usage: ReturnType<typeof usageHome>;
test.setTimeout(150_000);
test.beforeAll(async () => {
  usage = usageHome();
  dashboard = await startIsolatedDashboard({ env: usage.env });
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (usage) rmSync(usage.scratch, { recursive: true, force: true });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

/** The drawer of PAN-101 with its open question. */
async function open(page: Page, length: Length): Promise<{ drawer: Locator; card: Locator }> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1100, height: HEIGHT });
  await seedIssuePlaces(page, { issues: [asking(length)] });
  await page.goto(`${dashboard.baseUrl}/work/board?issue=PAN-101&tab=overview`, { waitUntil: 'domcontentloaded' });
  const drawer = page.getByTestId('issue-drawer');
  const card = drawer.getByTestId('question-card');
  await expect(card.getByRole('button', { name: new RegExp(OPTIONS[length].at(-1)!.label) })).toBeVisible({ timeout: 30_000 });
  return { drawer, card };
}

const corner = (element: Locator): Promise<number> => element.evaluate((node) => Number.parseFloat(getComputedStyle(node).borderTopLeftRadius));

/** The radius of a card in the theme of the page. */
const cardRadius = (page: Page): Promise<number> => page.evaluate(() => {
  const probe = document.body.appendChild(document.createElement('div'));
  probe.style.borderRadius = 'var(--radius)';
  const radius = Number.parseFloat(getComputedStyle(probe).borderTopLeftRadius);
  probe.remove();
  return radius;
});

const themeOf = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);

test('the question card has card corners in Rosewood', async ({ context }) => {
  for (const length of ['long', 'short'] as const) {
    const page = await context.newPage();
    const { drawer, card } = await open(page, length);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHT });
      for (const mode of ['light', 'dark'] as const) {
        const where = `${length} question, ${width}px, ${mode}`;
        await setLook(page, 'rosewood', mode === 'dark');
        const radius = await cardRadius(page);
        const tinted = await drawer.locator('[class*="badge-bg-"]').evaluateAll((nodes) => nodes
          .filter((node) => node.checkVisibility({ visibilityProperty: true }))
          .map((node) => ({ part: node.getAttribute('data-testid') ?? node.getAttribute('class')!, corner: Number.parseFloat(getComputedStyle(node).borderTopLeftRadius) })));
        expect(tinted.map(({ part }) => part), where).toContain('question-card');
        if (width === 1100) {
          const needsYou = page.getByTestId('flywheel-needs-you-indicator');
          await expect(needsYou, where).toHaveClass(/badge-bg-state-needs-you/);
          tinted.push({ part: 'flywheel-needs-you-indicator', corner: await corner(needsYou) });
        }
        expect(tinted.filter((part) => !(part.corner > 0 && part.corner <= radius)), `${where}: at most ${radius}px`).toEqual([]);
        if (process.env['PAN_8272_WRITE']) {
          await page.evaluate(() => document.fonts.ready);
          await expect(card).toBeInViewport({ ratio: 1 });
          await page.screenshot({ path: path.join(PICTURES, `drawer-${length}-${width}-${mode}.png`), animations: 'disabled' });
        }
      }
    }
    expect(await themeOf(page)).toBe('rosewood');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.close();
  }
});

test('the state badge is still a pill in Rosewood', async ({ page }) => {
  const { drawer } = await open(page, 'short');
  await setLook(page, 'rosewood', false);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    const badge = drawer.getByTestId('drawer-state-badge');
    await expect(badge).toBeVisible();
    const { height } = (await badge.boundingBox())!;
    expect(await corner(badge), `${width}px, ${height}px high`).toBeGreaterThanOrEqual(height / 2);
  }
  expect(await themeOf(page)).toBe('rosewood');
});

test('the other themes keep their corners', async ({ page }) => {
  const { card } = await open(page, 'long');
  for (const [theme, expected] of Object.entries(OTHER_THEMES)) {
    await setLook(page, theme, false);
    expect(await corner(card), theme).toBe(expected);
    expect(await themeOf(page)).toBe(theme);
  }
});
