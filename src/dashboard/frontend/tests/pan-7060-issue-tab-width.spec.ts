/**
 * PAN-7060 WI-11: the issue tab fits the page at every width (FR-1, FR-2, FR-7, FR-8, FR-9), and
 * the shared components render the same way in the issue drawer (D-9).
 *
 * Seeded with openSeededHome (tests/fixtures/project-home.ts), which also routes everything the
 * command-deck shell reads beyond the store snapshot. Runs against an isolated dashboard;
 * `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, pageProblems, sweepPage } from './fixtures/page-sweep.js';
import { openSeededHome } from './fixtures/project-home.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const PROJECT_KEY = 'overdeck';
const LONG_AGENT_ID = 'agent-pan-101-review-requirements';
const LONG_MODEL = 'Claude Opus 5.6 (1M context) · claude-code';

/** Overwrites the agent-id and model facts in the DOM with longer text, as useLongTitle does in tests/pan-6977-responsive.spec.ts. */
async function useLongAgentFacts(page: Page): Promise<void> {
  await page.evaluate(({ agentId, model }) => {
    const meta = document.querySelector('[data-testid="drawer-agent-meta"]');
    if (!meta) return;
    const idSpan = meta.querySelector<HTMLElement>('.font-mono-ui');
    if (idSpan) idSpan.textContent = agentId;
    // AgentMetaRow wraps each fact (and its trailing separator) in its own span; a leaf span
    // (no element children) is the fact's own text, not that wrapper — overwriting the wrapper
    // would also delete its separator.
    const modelSpan = [...meta.querySelectorAll<HTMLElement>('span')]
      .find((span) => span !== idSpan && span.children.length === 0 && /claude|opus|sonnet/i.test(span.textContent ?? ''));
    if (modelSpan) modelSpan.textContent = model;
  }, { agentId: LONG_AGENT_ID, model: LONG_MODEL });
}

async function openIssueTab(page: Page, baseUrl: string, tab: 'conversation' | 'overview'): Promise<void> {
  await openSeededHome(page, baseUrl, { theme: 'light', needsYou: false });
  await page.goto(`${baseUrl}/command-deck/${PROJECT_KEY}/PAN-101?tab=${tab}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
  // Only the session entry (conversation/terminal) renders DrawerAgentSession and its
  // drawer-agent-meta row; ?tab=overview renders IssueDrawerDetails instead, which has none.
  if (tab === 'conversation') {
    await expect(page.getByTestId('drawer-agent-meta')).toBeVisible({ timeout: 30_000 });
    await useLongAgentFacts(page);
  }
}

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

for (const tab of ['conversation', 'overview'] as const) {
  test(`sweeps clean on ?tab=${tab}`, async ({ page }) => {
    await openIssueTab(page, dashboard.baseUrl, tab);
    expect(await sweepPage(page)).toEqual([]);
  });
}

function tabLines(tabs: HTMLElement): number {
  const tops = new Set([...tabs.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => Math.round(tab.getBoundingClientRect().top)));
  return tops.size;
}

for (const width of [480, 360] as const) {
  test(`shows every tab and all six steps inside the page at ${width}px, tabs on two lines`, async ({ page }) => {
    await openIssueTab(page, dashboard.baseUrl, 'conversation');
    await page.evaluate(async (px) => {
      const main = document.querySelector('main')!;
      main.style.flex = 'none';
      main.style.width = `${px}px`;
      for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, width);
    await expect.poll(() => page.evaluate(pageProblems)).toEqual([]);
    const lines = await page.getByTestId('drawer-tabs').evaluate(tabLines);
    expect(lines).toBe(2);
    if (width === 360) {
      const name = page.locator('[data-testid="drawer-agent-name"], [data-testid="drawer-agent-picker"]').first();
      const toggle = page.getByRole('tablist', { name: 'Agent session view' });
      const [nameBox, toggleBox] = await Promise.all([name.boundingBox(), toggle.boundingBox()]);
      expect(nameBox).not.toBeNull();
      expect(toggleBox).not.toBeNull();
      const overlaps = nameBox!.x < toggleBox!.x + toggleBox!.width && nameBox!.x + nameBox!.width > toggleBox!.x
        && nameBox!.y < toggleBox!.y + toggleBox!.height && nameBox!.y + nameBox!.height > toggleBox!.y;
      expect(overlaps).toBe(false);
    }
  });
}

test('the tabs and the pipeline steps take one line at 1656px', async ({ page }) => {
  await openIssueTab(page, dashboard.baseUrl, 'conversation');
  await page.evaluate(async () => {
    const main = document.querySelector('main')!;
    main.style.flex = 'none';
    main.style.width = '1656px';
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  const tabLineCount = await page.getByTestId('drawer-tabs').evaluate(tabLines);
  expect(tabLineCount).toBe(1);
  const stripLines = await page.getByTestId('drawer-pipeline-strip').evaluate((strip) => {
    const tops = new Set([...strip.querySelectorAll<HTMLElement>('[data-phase]')].map((btn) => Math.round(btn.getBoundingClientRect().top)));
    return tops.size;
  });
  expect(stripLines).toBe(1);
});

test('the issue drawer: one line at 1600px, clean sweep of the drawer at 375px', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', needsYou: false });
  // A fresh isolated profile has no overdeck:last-tab footprint, so it defaults to simple mode,
  // where /issues/:id opens the simple issue page instead of the drawer (lib/simple/uiMode.ts).
  await page.addInitScript(() => localStorage.setItem('overdeck:ui-mode', 'advanced'));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${dashboard.baseUrl}/issues/PAN-101`, { waitUntil: 'domcontentloaded' });
  const drawer = page.getByTestId('issue-drawer');
  await expect(drawer).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
  const tabLineCount = await page.getByTestId('drawer-tabs').evaluate(tabLines);
  expect(tabLineCount).toBe(1);
  const stripLines = await page.getByTestId('drawer-pipeline-strip').evaluate((strip) => {
    const tops = new Set([...strip.querySelectorAll<HTMLElement>('[data-phase]')].map((btn) => Math.round(btn.getBoundingClientRect().top)));
    return tops.size;
  });
  expect(stripLines).toBe(1);

  await page.setViewportSize({ width: 375, height: 900 });
  await expect.poll(() => page.evaluate(pageProblems, '[data-testid="issue-drawer"]')).toEqual([]);
});
