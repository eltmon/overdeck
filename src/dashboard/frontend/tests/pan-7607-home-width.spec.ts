/**
 * Home lays out for its own width, not the window's (PAN-7607). "Page width" is
 * the width of `<main>`, set inside a much wider window.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 */

import { test, expect, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { boxesInOneFrame, type Box } from './fixtures/one-frame-boxes.js';
import { PAGE_WIDTHS, pageProblems, setPageWidth, sweepPage, SWEEP_VIEWPORT } from './fixtures/page-sweep.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const PROJECT_NAME = 'customer-onboarding-analytics-pipeline';

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

const FABLE_MODEL = { id: 'claude-fable-5', name: 'Claude Fable 5 (1M context)', costPer1MTokens: 30 };

type Mode = 'simple' | 'advanced';

async function installFixtures(page: Page, mode: Mode): Promise<void> {
  await page.addInitScript((uiMode) => {
    localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, mode);

  const project = { key: 'long', name: PROJECT_NAME, path: '/home/user/Projects/long' };

  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({
      response,
      json: { ...json, models: { ...json.models, default_conversation_model: FABLE_MODEL.id } },
    });
  });
  await page.route('**/api/settings/available-models', (route) => route.fulfill({ json: { anthropic: [FABLE_MODEL] } }));
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 10.77 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function openHome(page: Page, mode: Mode): Promise<void> {
  await installFixtures(page, mode);
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
}

const centerY = (box: Box) => box.y + box.height / 2;
const sameRow = (a: Box, b: Box) => Math.abs(centerY(a) - centerY(b)) <= 4;

/** The composer toolbar's controls, left to right in the one-row layout. */
async function toolbarBoxes(page: Page) {
  const card = page.getByTestId('home-composer-card');
  return boxesInOneFrame(page, {
    attach: card.getByRole('button', { name: 'Attach files' }),
    project: card.getByTestId('home-composer-project'),
    model: card.getByTestId('home-composer-model'),
    modelLabel: card.getByTestId('home-composer-model').locator('[class*="pickerLabel"]').first(),
    effort: card.getByTestId('home-composer-effort'),
    sendMode: card.getByTestId('home-composer-send-mode'),
    mic: card.getByRole('button', { name: 'Voice input' }),
    send: card.getByRole('button', { name: 'Start a conversation' }),
    arrow: card.getByRole('button', { name: 'Other ways to send' }),
  });
}

/** No control starts before the one to its left ends. */
function overlaps(row: Array<[string, Box]>): string[] {
  const sorted = [...row].sort((a, b) => a[1].x - b[1].x);
  return sorted.slice(1).flatMap(([name, box], i) => {
    const [before, left] = sorted[i]!;
    return box.x >= left.x + left.width - 0.5 ? [] : [`${before} overlaps ${name}`];
  });
}

// The sheet: a row in every section, with titles long enough to be cut.

const SHEET_WIDTHS = [...PAGE_WIDTHS, 640, 760];
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = (n: number) => ({ url: `https://github.com/eltmon/overdeck/pull/${n}`, number: n, reviewState: 'approved', checks: 'green', mergeable: true });
/** Cut to 90 characters. */
const long = (start: string) => `${start} without losing what the operator already typed into the composer before the reload`.slice(0, 90);
/** Underscores give the browser no place to break, as a long file name does. */
const LONG_FILE = `src/dashboard/frontend/src/components/home/${'a_very_long_component_name_'.repeat(5)}.tsx`;

function issue(identifier: string, title: string, state: string, extra: Record<string, unknown> = {}) {
  return { id: identifier, identifier, title: long(title), status: 'In Progress', priority: 2, labels: [], url: '', state, createdAt: ago(60 * 48), ...extra };
}

const agent = (issueId: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: `agent-${issueId.toLowerCase()}`, issueId, role: 'work', status, runtime: 'claude-code', model: 'fable-5', startedAt: ago(124), lastActivity: ago(8), ...extra,
});

const pane = (issueId: string) => ({ id: `pane-${issueId}`, issue: issueId, role: 'work', harness: 'claude-code', model: 'fable-5', state: 'working' });

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    issues: [
      issue('PAN-9131', 'Release notes for v0.94: group the fourteen fixes by area', 'in_progress'),
      issue('PAN-9112', 'Pending secret requests survive a dashboard restart', 'in_progress'),
      issue('PAN-5754', 'Design: isolate agents from the operator credential', 'in_review'),
      issue('PAN-9001', 'Docs: move the public API docs into their own repo', 'done'),
      issue('PAN-6024', 'Archive from the CLI fails with "Missing origin"', 'in_progress'),
      issue('PAN-7001', 'Retry the merge train after a red required check', 'in_review'),
      issue('PAN-7002', 'Resume a stuck work agent from its last transcript', 'in_progress'),
      issue('PAN-7003', 'Show the cost of each review cycle on the issue page', 'planned', { hasPlan: true }),
      issue('PAN-7004', 'Offer a keyboard shortcut for the activity feed', 'todo', { createdAt: ago(30) }),
    ],
    agents: [
      agent('PAN-9131', 'running', {
        pendingInputCount: 1,
        pendingInputKinds: ['askUserQuestion'],
        pendingAskUserQuestion: { toolUseId: 'tu-9131', askedAt: ago(8), questions: [{ question: 'Group the 14 fixes by area (Dashboard, CLI, Pipeline), or list them by date?', options: [] }] },
      }),
      agent('PAN-9112', 'running'),
      agent('PAN-9001', 'stopped', { lastActivity: ago(60 * 20) }),
      agent('PAN-6024', 'stopped', { paused: true, pausedReason: 'operator hold', pausedAt: ago(60 * 24) }),
      agent('PAN-7001', 'stopped'),
      agent('PAN-7002', 'running'),
    ],
    backendPanes: [pane('PAN-9131'), pane('PAN-9112'), pane('PAN-7002')],
    derivedIssueStates: [
      { issueId: 'PAN-9131', state: 'working' },
      { issueId: 'PAN-9112', state: 'working' },
      { issueId: 'PAN-5754', state: 'ready', pr: PR(9011) },
      { issueId: 'PAN-9001', state: 'merged', pr: PR(9028) },
      { issueId: 'PAN-6024', state: 'working' },
      { issueId: 'PAN-7001', state: 'changes-requested', pr: PR(9031) },
      { issueId: 'PAN-7002', state: 'working', attention: 'stuck' },
      { issueId: 'PAN-7003', state: 'planned' },
    ],
    memory: {
      healthByIssueId: {
        'PAN-9112': { projectId: 'overdeck', issueId: 'PAN-9112', status: 'failing', reason: 'extract', detail: 'HTTP 401 unauthorized: the subscription token expired', updatedAt: ago(5) },
      },
      observationsByIssueId: {
        'PAN-9112': [{
          id: 'obs-1', timestamp: ago(4), projectId: 'overdeck', workspaceId: 'feature-pan-9112', issueId: 'PAN-9112', runId: 'run-1', sessionId: 'session-1',
          agentRole: 'work', agentHarness: 'claude-code', gitBranch: 'feature/pan-9112', sourceTranscriptOffset: 0, actionStatus: 'fixing',
          narrative: 'Kept the pending requests across a restart.', summary: 'Pending requests are stored before the restart', files: [LONG_FILE], tags: ['dashboard'],
          tokens: { prompt: 1, completion: 1, total: 2 }, model: 'fable-5',
        }],
      },
    },
  } as unknown as DashboardSnapshot;
}

async function installSheetFixtures(page: Page, mode: Mode): Promise<void> {
  const entry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(({ cached, uiMode }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cached));
    localStorage.setItem('overdeck:ui-mode', uiMode);
  }, { cached: entry, uiMode: mode });
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 10.77 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({
    json: [
      { key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' },
      { key: 'long', name: PROJECT_NAME, path: '/home/user/Projects/long' },
    ],
  }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** Every section must hold its row, or the sweep passes on an empty page. */
async function openSheet(page: Page, mode: Mode): Promise<void> {
  await installSheetFixtures(page, mode);
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
  const main = page.locator('main');
  for (const more of await main.getByRole('button', { name: /^Show \d+ more$/ }).all()) await more.click();
  for (const id of ['#home-needs', '#home-ready', '#home-working', '#home-finished']) {
    await expect(page.locator(id)).toBeVisible();
  }
  await expect(page.getByRole('textbox', { name: 'Your answer' })).toBeVisible();
  if (mode === 'advanced') {
    for (const name of ['Recover', 'Tell it to fix them', 'Resume', 'Start work', 'Plan and start…']) {
      await expect(main.getByRole('button', { name, exact: true }).first(), name).toBeVisible();
    }
    await expect(page.getByTestId('home-memory-activity-row')).toBeVisible();
    await expect(page.getByTestId('home-memory-failure')).toBeVisible();
  }
}

async function openDetails(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelectorAll<HTMLDetailsElement>('main details').forEach((d) => { d.open = true; }));
}

/** Every Advanced table row's title cell: its width, and how many lines its title takes. */
async function titleCells(page: Page): Promise<Array<{ title: string; width: number; lines: number }>> {
  return page.getByTestId('home-row-title').evaluateAll((cells) => cells.map((cell) => {
    const title = cell.firstElementChild as HTMLElement;
    return {
      title: title.textContent ?? '',
      width: cell.getBoundingClientRect().width,
      lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)),
    };
  }));
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-7607 Home lays out for its own width', () => {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}: the composer toolbar follows the width of its card, not of the window`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: SWEEP_VIEWPORT });
      try {
        const page = await context.newPage();
        await openHome(page, mode);
        const card = page.getByTestId('home-composer-card');
        await expect(card.getByTestId('home-composer-project')).toHaveText(`In ${PROJECT_NAME}`);
        await expect(card.getByRole('img', { name: 'Expensive model' })).toBeVisible();
        await expect(card.getByTestId('home-composer-send-mode')).toBeVisible();

        for (const width of [736, 640, 620]) {
          await setPageWidth(page, width);
          const { modelLabel, ...controls } = await toolbarBoxes(page);
          for (const [name, box] of Object.entries(controls)) {
            expect(sameRow(box, controls.attach), `${name} is on the + row at ${width} px`).toBe(true);
          }
          expect(modelLabel.width, `model label at ${width} px`).toBeGreaterThanOrEqual(24);
          expect(overlaps(Object.entries(controls)), `at ${width} px`).toEqual([]);
          // The long project name gives way, not the model picker.
          const chipCutBy = await card.getByText(`In ${PROJECT_NAME}`).evaluate((el) => el.scrollWidth - el.clientWidth);
          expect(chipCutBy, `the project chip is cut short at ${width} px`).toBeGreaterThan(0);
        }

        await setPageWidth(page, 600);
        const { project, model, effort, sendMode, attach, mic, send } = await toolbarBoxes(page);
        for (const [name, box] of Object.entries({ effort, sendMode })) {
          expect(sameRow(box, model), `${name} is on the pickers row`).toBe(true);
        }
        for (const [name, box] of Object.entries({ mic, send })) {
          expect(sameRow(box, attach), `${name} is on the + row`).toBe(true);
        }
        expect(centerY(model) - centerY(project)).toBeGreaterThan(10);
        expect(centerY(attach) - centerY(model)).toBeGreaterThan(10);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}: the sheet fits and stays readable at every page width`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: SWEEP_VIEWPORT });
      try {
        const page = await context.newPage();
        await openSheet(page, mode);
        await openDetails(page);

        const found: string[] = [];
        for (const width of SHEET_WIDTHS) {
          found.push(...await sweepPage(page, [width]));
          if (mode === 'simple') continue;
          const cells = await titleCells(page);
          expect(cells.length).toBeGreaterThan(6);
          found.push(...cells.filter((c) => c.width < 150).map((c) => `${width}: title "${c.title}" has ${Math.round(c.width)} px`));
          if (width === 480) {
            found.push(...cells.filter((c) => c.lines < 2).map((c) => `${width}: title "${c.title}" does not wrap`));
          }
        }
        expect(found).toEqual([]);

        await setPageWidth(page, 480);
        const answer = page.getByRole('textbox', { name: 'Your answer' });
        expect((await answer.boundingBox())!.height).toBeGreaterThanOrEqual(30);
        if (mode === 'advanced') {
          const { overflow, height } = await page.getByText(LONG_FILE).evaluate((el) => ({
            overflow: el.getBoundingClientRect().right - el.parentElement!.getBoundingClientRect().right,
            height: el.getBoundingClientRect().height,
          }));
          expect(overflow, 'the file path stays inside its box').toBeLessThanOrEqual(1);
          expect(height, 'the file path wraps').toBeGreaterThan(24);
        }
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  // No setPageWidth here: a real window, with the left column as it ships.
  for (const width of [1024, 976]) {
    test(`advanced is clean in a real ${width} px window`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height: 768 } });
      try {
        const page = await context.newPage();
        await openSheet(page, 'advanced');
        await openDetails(page);
        await expect.poll(() => page.evaluate(pageProblems)).toEqual([]);
        expect((await titleCells(page)).filter((c) => c.width < 150)).toEqual([]);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }
});
