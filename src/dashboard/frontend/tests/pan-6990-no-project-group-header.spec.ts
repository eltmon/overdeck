/** PAN-6990. Run npm run build first. The isolated dashboard serves dist. */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const registeredProjects = [
  { key: 'alpha', name: 'Alpha', path: '/workspaces/alpha' },
  { key: 'beta', name: 'Beta', path: '/workspaces/beta' },
];

function row(id: number, name: string, cwd: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    title: name,
    tmuxSession: `conv-${name}`,
    status: 'ended',
    cwd,
    issueId: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 12, -id)).toISOString(),
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    startedBy: 'operator',
    ...extra,
  };
}

// Four Inbox rows under alpha, a root with a cross-project successor under
// beta, two rows under beta, three rows outside every root (No project), and
// one No project row in Needs you.
const conversations = [
  row(1, 'alpha-row-1', '/workspaces/alpha'),
  row(2, 'alpha-row-2', '/workspaces/alpha'),
  row(3, 'alpha-row-3', '/workspaces/alpha'),
  row(4, 'alpha-row-4', '/workspaces/alpha'),
  row(5, 'alpha-root', '/workspaces/alpha'),
  row(6, 'beta-successor', '/workspaces/beta', { parentConversationId: 5, parentConversationName: 'alpha-root' }),
  row(7, 'beta-row-1', '/workspaces/beta'),
  row(8, 'beta-row-2', '/workspaces/beta'),
  row(9, 'unscoped-row-1', '/workspaces'),
  row(10, 'unscoped-row-2', '/workspaces'),
  row(11, 'unscoped-row-3', '/workspaces'),
  row(12, 'unscoped-needs-you', '/workspaces', { pendingInputCount: 1 }),
];

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function openAllProjects(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript((t) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, theme);
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: registeredProjects }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
}

for (const theme of ['light', 'dark'] as const) {
  test(`No project group header is a visible, separated group at 1440 px (${theme})`, async ({ page }) => {
    await openAllProjects(page, theme);

    const noProjectHeader = page.getByTestId('conversation-project-group-__no-project__');
    await expect(noProjectHeader).toBeVisible({ timeout: 30_000 });
    const alphaHeader = page.getByTestId('conversation-project-group-alpha');
    const betaHeader = page.getByTestId('conversation-project-group-beta');
    await expect(alphaHeader).toBeVisible();
    await expect(betaHeader).toBeVisible();

    // The No project mark is a visible dashed outline, not a grey-on-grey square.
    const noProjectMark = noProjectHeader.locator('[data-mark]');
    await expect(noProjectMark).toHaveAttribute('data-mark', 'no-project');
    const noProjectMarkStyle = await noProjectMark.evaluate((el) => {
      const s = getComputedStyle(el);
      return { borderTopStyle: s.borderTopStyle, borderTopWidth: s.borderTopWidth, borderTopColor: s.borderTopColor };
    });
    const noProjectHeaderBg = await noProjectHeader.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(noProjectMarkStyle.borderTopStyle).toBe('dashed');
    expect(noProjectMarkStyle.borderTopWidth).toBe('1px');
    expect(noProjectMarkStyle.borderTopColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(noProjectMarkStyle.borderTopColor).not.toBe(noProjectHeaderBg);

    // Every group header has the same divider: a 1px solid top border and equal top padding.
    const alphaHeaderStyle = await alphaHeader.evaluate((el) => {
      const s = getComputedStyle(el);
      return { borderTopStyle: s.borderTopStyle, borderTopWidth: s.borderTopWidth, paddingTop: s.paddingTop };
    });
    const noProjectHeaderStyle = await noProjectHeader.evaluate((el) => {
      const s = getComputedStyle(el);
      return { borderTopStyle: s.borderTopStyle, borderTopWidth: s.borderTopWidth, paddingTop: s.paddingTop };
    });
    expect(alphaHeaderStyle.borderTopStyle).toBe('solid');
    expect(alphaHeaderStyle.borderTopWidth).toBe('1px');
    expect(noProjectHeaderStyle).toEqual(alphaHeaderStyle);

    // The Needs you No project row's mark is the same dashed variant.
    const needsYouRow = page.locator('[data-conversation-name="unscoped-needs-you"]');
    await expect(needsYouRow).toBeVisible();
    await expect(needsYouRow.locator('[data-mark]')).toHaveAttribute('data-mark', 'no-project');

    // The cross-project successor lies after the beta header and before the No project header.
    const betaSuccessorRow = page.locator('[data-conversation-name="beta-successor"]');
    await expect(betaSuccessorRow).toBeVisible();
    const order = await page.evaluate(() => {
      const beta = document.querySelector('[data-testid="conversation-project-group-beta"]')!;
      const noProject = document.querySelector('[data-testid="conversation-project-group-__no-project__"]')!;
      const successor = document.querySelector('[data-conversation-name="beta-successor"]')!;
      const afterBeta = !!(beta.compareDocumentPosition(successor) & Node.DOCUMENT_POSITION_FOLLOWING);
      const beforeNoProject = !!(successor.compareDocumentPosition(noProject) & Node.DOCUMENT_POSITION_FOLLOWING);
      return { afterBeta, beforeNoProject };
    });
    expect(order.afterBeta).toBe(true);
    expect(order.beforeNoProject).toBe(true);

    const dir = process.env.PAN6990_SCREENSHOT_DIR;
    const file = `left-list-1440-${theme}.png`;
    await page.getByTestId('left-conversations').screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file) });
  });
}
