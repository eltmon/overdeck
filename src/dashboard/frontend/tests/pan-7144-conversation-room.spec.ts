/**
 * PAN-7144: the conversation list is the largest block of the left column's
 * lower part and scrolls, whatever the Workspaces section holds. Every API is
 * mocked over an isolated dashboard. Run `npm run build` first: it serves dist.
 * Set PAN7144_SCREENSHOT_DIR to keep the screenshots.
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { waitForDelayedBanner } from './fixtures/delayed-banner.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const project = { key: 'overdeck', name: 'Overdeck', path: '/workspaces/overdeck' };
const LAST = 60;
const conversations = Array.from({ length: LAST }, (_, index) => ({
  id: index + 1, name: `conversation-${index + 1}`, title: `Conversation ${index + 1}`,
  tmuxSession: `conv-${index + 1}`, status: 'ended', cwd: project.path, projectKey: project.key,
  issueId: null, createdAt: new Date(Date.UTC(2026, 11, 1, 12, -index)).toISOString(),
  endedAt: null, lastAttachedAt: null, sessionAlive: false,
}));
const issues = Array.from({ length: 40 }, (_, index) => ({
  issueId: `PAN-${index + 1}`, title: `Issue ${index + 1}`, projectName: project.name,
  branch: `feature/pan-${index + 1}`, status: 'running', stateLabel: 'Todo', agentStatus: null,
  hasPlanning: true, hasPrd: false, hasState: false, isShadow: false, resourceSources: ['workspace'],
  resourceDetails: {
    hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 0, tmuxSessionCount: 0,
    prs: [], hasXbrief: false, hasTasks: false, dockerContainerCount: 0,
  },
}));

function ticket(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `ws-${n}`, projectId: 'overdeck', kind: 'issue', origin: 'pipeline', name: `feature-pan-${n}`, issueId: `PAN-${n}`,
    isFavorite: false, isArchived: false, title: `Ticket ${n}`, lastAccessedAt: 1000 - n, memoryPhase: null,
    projectName: 'Overdeck', pipeline: { state: 'working' }, ...extra,
  };
}
/** Twelve ordinary issues: what every project has, and none of them a workspace to the operator. */
const ordinary = Array.from({ length: 12 }, (_, index) => ticket(index + 1));
const spanning = [101, 102].map((n) => ticket(n, {
  memberProjects: ['overdeck', 'krux'], pipeline: { state: 'working', landedCount: 0, requiredCount: 2 },
}));

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function mock(page: Page, registry: unknown[]) {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.leftColumnConversationScope', 'all');
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route(/\/api\/workspace-registry(\?.*)?$/, (route) => route.fulfill({ json: { workspaces: registry } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: issues }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
}

const heightOf = (page: Page, testId: string) => page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect().height ?? 0, testId);

/** True when the New conversation button is wholly on screen and nothing is drawn over it. */
const newConversationClear = (page: Page) => page.evaluate(() => {
  const button = document.querySelector('[data-testid="left-column"] [data-testid="new-conversation-button"]')!;
  const box = button.getBoundingClientRect();
  return [box.top + 2, box.top + box.height / 2, box.bottom - 2]
    .every((y) => button.contains(document.elementFromPoint(box.left + box.width / 2, y)));
});

const row = (page: Page, n: number) => page.getByTestId('left-column-conversations').locator(`[data-conversation-name="conversation-${n}"]`).first();

async function wheelToLastRow(page: Page) {
  await page.getByTestId('left-column-conversations').hover();
  await expect.poll(async () => {
    await page.mouse.wheel(0, 600);
    return page.evaluate((name) => {
      const found = document.querySelector(`[data-testid="left-column-conversations"] [data-conversation-name="${name}"]`)?.getBoundingClientRect();
      const pane = document.querySelector('[data-testid="left-column-conversations"]')!.getBoundingClientRect();
      return found !== undefined && found.top >= pane.top - 1 && found.bottom <= pane.bottom + 1;
    }, `conversation-${LAST}`);
  }, { timeout: 15_000 }).toBe(true);
}

const VIEWPORTS = [{ width: 1400, height: 905 }, { width: 1366, height: 768 }, { width: 1500, height: 1200 }];
const DECKS = [['project', `/command-deck/${project.name}`], ['all', '/command-deck/__all-projects__'], ['none', '/pipeline']] as const;

for (const viewport of VIEWPORTS) {
  for (const [tickets, registry] of [['no spanning ticket', ordinary], ['two spanning tickets', [...ordinary, ...spanning]]] as const) {
    for (const [deck, url] of DECKS) {
      test(`${viewport.width}x${viewport.height}, deck ${deck}, ${tickets}`, async ({ browser }) => {
        const context = await browser.newContext({ viewport });
        try {
          const page = await context.newPage();
          await mock(page, registry);
          await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
          await expect(page.getByTestId('left-column-lists')).toBeVisible({ timeout: 30_000 });
          if (deck !== 'none') await expect(row(page, 1)).toBeAttached({ timeout: 30_000 });
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(300); // the registry answer and the divider's ResizeObserver settle

          const heights = Object.fromEntries(await Promise.all(
            ['left-column', 'left-column-top', 'left-column-workspaces', 'left-column-lists', 'left-column-conversations', 'left-column-lower']
              .map(async (id) => [id, Math.round(await heightOf(page, id))]),
          )) as Record<string, number>;
          const dir = process.env.PAN7144_SCREENSHOT_DIR;
          const shot = `${viewport.width}x${viewport.height}-${deck}-${tickets.split(' ')[0]}.png`;
          await page.getByTestId('left-column').screenshot({ path: dir ? path.join(dir, shot) : test.info().outputPath(shot) });

          expect(await newConversationClear(page), 'New conversation is not covered').toBe(true);
          const section = page.getByTestId('sidebar-workspaces');
          await expect(page.getByTestId(/^sidebar-ticket-workspace-ws-\d$/)).toHaveCount(0);
          if (tickets === 'no spanning ticket') {
            await expect(section).toHaveCount(0);
            expect(heights['left-column-workspaces']).toBe(0);
          } else {
            await expect(section.getByTestId('sidebar-all-workspaces')).toHaveText('All workspaces · 2 active');
            expect(heights['left-column-workspaces']).toBeLessThanOrEqual(heights['left-column']! / 4 + 1);
          }
          if (deck === 'none') return;

          const conversationHeight = heights['left-column-conversations']!;
          expect(conversationHeight).toBeGreaterThanOrEqual(199);
          expect(conversationHeight).toBeGreaterThan(heights['left-column-workspaces']!);
          expect(conversationHeight).toBeGreaterThan(heights['left-column-lower']!);

          const last = row(page, LAST);
          await expect(last).not.toBeInViewport();
          await wheelToLastRow(page);
          expect(await newConversationClear(page), 'New conversation stays clear after scrolling').toBe(true);
        } finally {
          await context.close();
        }
      });
    }
  }
}

async function drag(page: Page, dividerId: string, dy: number) {
  const box = (await page.getByTestId(dividerId).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 6 });
  await page.mouse.up();
}

test('every line drags both ways, survives a reload, and never takes the conversation minimum', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1200 } });
  try {
    const page = await context.newPage();
    await mock(page, [...ordinary, ...spanning]);
    const open = async () => {
      await expect(page.getByTestId('sidebar-all-workspaces')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('issues-section-count')).toHaveText('40');
      await expect(row(page, 1)).toBeAttached();
      // The last line keeps a share of the column, not pixels: a banner that comes after the drag takes
      // that share of its 35 px from the list.
      await waitForDelayedBanner(page);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);
    };
    await page.goto(`${dashboard.baseUrl}/command-deck/${project.name}`, { waitUntil: 'domcontentloaded' });
    await open();

    // [line, the block above it]
    const lines = [
      ['left-column-top-divider', 'left-column-top'],
      ['left-column-workspaces-divider', 'left-column-workspaces'],
      ['left-column-split-divider', 'left-column-conversations'],
    ] as const;
    for (const [line, block] of lines) {
      const start = await heightOf(page, block);
      await drag(page, line, -60);
      await expect.poll(async () => Math.abs(await heightOf(page, block) - (start - 60)), { message: `${line} up` }).toBeLessThanOrEqual(6);
      await drag(page, line, 40);
      await expect.poll(async () => Math.abs(await heightOf(page, block) - (start - 20)), { message: `${line} down` }).toBeLessThanOrEqual(10);
    }

    // The Workspaces line goes past the default quarter, and stops at the conversation minimum.
    await drag(page, 'left-column-workspaces-divider', 200);
    expect(await heightOf(page, 'left-column-workspaces')).toBeGreaterThan(await heightOf(page, 'left-column') / 4);
    await drag(page, 'left-column-workspaces-divider', 700);
    expect(await heightOf(page, 'left-column-conversations')).toBeGreaterThanOrEqual(159);

    const blocks = lines.map(([, block]) => block);
    const saved = await Promise.all(blocks.map((block) => heightOf(page, block)));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await open();
    for (const [index, block] of blocks.entries()) {
      await expect.poll(async () => Math.abs(await heightOf(page, block) - saved[index]!), { message: `${block} after reload` }).toBeLessThanOrEqual(3);
    }
    await wheelToLastRow(page);

    // The same saved heights on a shorter window.
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect.poll(() => heightOf(page, 'left-column-conversations')).toBeGreaterThanOrEqual(159);
    expect(await newConversationClear(page)).toBe(true);
    await wheelToLastRow(page);

    // The smallest navigation block still shows New conversation whole.
    await drag(page, 'left-column-top-divider', -600);
    expect(await newConversationClear(page)).toBe(true);

    // Double-click and the arrow keys work on the new line too.
    await page.setViewportSize({ width: 1500, height: 1200 });
    const workspaces = page.getByTestId('left-column-workspaces-divider');
    await workspaces.dblclick();
    expect(await page.evaluate(() => localStorage.getItem('overdeck.ui.leftColumnWorkspacesHeight'))).toBeNull();
    const before = await heightOf(page, 'left-column-workspaces');
    await workspaces.press('ArrowDown');
    await expect.poll(async () => Math.round(await heightOf(page, 'left-column-workspaces') - before)).toBe(16);
  } finally {
    await context.close();
  }
});
