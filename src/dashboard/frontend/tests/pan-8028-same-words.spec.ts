/**
 * PAN-8028: one issue has one word for its state. Home, Work, Board, Backlog, the issue and its hover card show the
 * same word for a seeded issue, at 390 and 1440 px, and no page scrolls sideways. Saves the pictures in
 * docs/screenshots/pan-8028/.
 *
 * Runs against an isolated dashboard, never the operator's, in the browser context of the test. The states are seeded
 * through the snapshot cache and `/ws/rpc` is closed, as in pan-7616-issue-times.spec.ts. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ISSUE_WORDS, type DerivedIssueState } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8028');
const PROJECT = 'overdeck';
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const PR = { url: 'https://github.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;

interface Seed { id: string; title: string; word: string; tracker: 'todo' | 'in_progress' | 'in_review'; derived: Omit<DerivedIssueState, 'issueId'>; agent?: 'working' | 'blocked' | 'idle'; reason?: string }
const SEEDS: readonly Seed[] = [
  { id: 'PAN-9801', title: 'Sort the notes by date', word: ISSUE_WORDS.notStarted, tracker: 'todo', derived: { state: 'backlog' } },
  { id: 'PAN-9802', title: 'Keep the draft of a message', word: ISSUE_WORDS.plannedNotStarted, tracker: 'todo', derived: { state: 'planned' } },
  { id: 'PAN-9803', title: 'Remember the last open project', word: ISSUE_WORDS.building, tracker: 'in_progress', derived: { state: 'working', agentLive: true }, agent: 'working' },
  { id: 'PAN-9804', title: 'Close the menu with Escape', word: ISSUE_WORDS.needsYou, tracker: 'in_progress', derived: { state: 'working', agentLive: true, attention: 'needs-you' }, agent: 'blocked' },
  { id: 'PAN-9805', title: 'Count the words of a note', word: ISSUE_WORDS.inReview, tracker: 'in_review', derived: { state: 'in-review', pr: PR } },
  { id: 'PAN-9806', title: 'Read the settings only once', word: ISSUE_WORDS.changesRequested, tracker: 'in_review', derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' } } },
  { id: 'PAN-9807', title: 'Show the newest release first', word: ISSUE_WORDS.ready, tracker: 'in_review', derived: { state: 'ready', pr: { ...PR, reviewState: 'approved', approvedAtHead: true, checks: 'green' } } },
  { id: 'PAN-9808', title: 'Fold the long lists', word: ISSUE_WORDS.building, tracker: 'in_progress', derived: { state: 'working', agentLive: true, attention: 'stuck' }, agent: 'idle', reason: 'the agent got stuck' },
  { id: 'PAN-9809', title: 'Mark the open tab', word: ISSUE_WORDS.building, tracker: 'in_progress', derived: { state: 'working', agentLive: true, attention: 'api-error' }, agent: 'idle', reason: 'the agent cannot go on' },
];
const TO_START = SEEDS.slice(0, 2);
const STARTED = SEEDS.slice(2);
const STOPPED = SEEDS.filter(({ reason }) => reason);
/** The words of the table and the ones that it replaced, also as the old badges wrote them. */
const KNOWN = [...new Set<string>([
  ...Object.values(ISSUE_WORDS), 'Writing code', 'Paused mid-work', 'Being checked', 'Problems found', 'Almost there', 'Set aside', 'Unmerged commits', 'Agent working',
  'WORK RUNNING', 'READY TO MERGE', 'CHANGES REQUESTED', 'REVIEW RUNNING', 'AWAITING REVIEW', 'QUEUED FOR PLAN', 'PLAN READY', 'INPUT',
])].sort((a, b) => b.length - a.length);

const SEQUENCE = {
  edges: [], zones: [], unranked: [], project: PROJECT, autoPickupBacklog: false, slots: { inUse: 1, free: 3 },
  nodes: TO_START.map(({ id, title, derived }, index) => ({
    issueId: id, title, rank: index + 1, place: index + 1, line: null, wait: null, frees: [], blockers: [], heldZones: [], size: 'S', importance: 'medium', score: 50, condition: 'ok',
    dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'It is small.', gate: 'auto', planning: derived.state === 'planned' ? 'planned' : 'none',
    isEpic: false, inPipeline: false, hasPrd: false, ready: false,
    state: { ready: false, planned: derived.state === 'planned', parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, epic: false, gate: 'auto' },
  })),
};

test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function open(page: Page, route: string): Promise<void> {
  const agents = SEEDS.flatMap(({ id, agent }) => (agent ? [{
    id: `agent-${id.toLowerCase()}`, issueId: id, role: 'work', status: 'running', model: 'claude-opus-5-5', startedAt: minutesAgo(40), lastActivity: minutesAgo(1),
    ...(agent === 'blocked' ? { hasPendingQuestion: true, pendingQuestionCount: 1 } : {}),
  }] : []));
  const data = {
    sequence: 1, timestamp: minutesAgo(0), specialists: [], agents,
    backendPanes: SEEDS.flatMap(({ id, agent }) => (agent ? [{ id: `pane-${id}`, issue: id, role: 'work', harness: 'claude-code', model: 'claude-opus-5-5', state: agent }] : [])),
    issues: SEEDS.map(({ id, title, tracker, derived }) => ({
      id, identifier: id, title, labels: [], priority: 2, state: tracker, status: { todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review' }[tracker], source: 'github', hasPlan: derived.state !== 'backlog',
      url: `https://github.test/issues/${id.slice(4)}`, createdAt: minutesAgo(300), updatedAt: minutesAgo(5),
    })),
    derivedIssueStates: SEEDS.map(({ id, derived }) => ({ issueId: id, ...derived })),
  };
  await page.addInitScript((cache) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { data, timestamp: minutesAgo(0), issuesStripped: false });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{ key: PROJECT, name: PROJECT, path: '/home/dev/overdeck', githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] }] }));
  await page.route('**/api/issues/resource-allocated*', (r) => r.fulfill({ json: STARTED.map(({ id, title, derived, agent }) => ({
    issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'in_progress', stateLabel: 'In Progress', state: derived.state,
    agentStatus: agent ? 'running' : null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false,
    sessions: agent ? [{ type: 'work', presence: 'active', status: 'running', model: 'claude-opus-5-5', sessionId: `agent-${id.toLowerCase()}`, startedAt: minutesAgo(40) }] : [],
  })) }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (r) => r.fulfill({ json: { today: { totalCost: 0, agentCount: 2, activeCount: 2, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await page.route('**/api/backlog/sequence*', (r) => r.fulfill({ json: SEQUENCE }));
  await page.route('**/api/backlog/sequencer-status*', (r) => r.fulfill({ json: { running: false, total: 0, processed: 0, startedAt: null } }));
  await page.route('**/api/orders*', (r) => r.fulfill({ json: { books: [] } }));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
  await page.evaluate(() => document.fonts.ready);
}

/** Every known word in what a person reads there, once for each time that it stands there. */
async function wordsIn(element: Locator): Promise<string[]> {
  let text = await element.innerText();
  const found: string[] = [];
  for (const word of KNOWN) {
    const parts = text.split(word);
    found.push(...parts.slice(1).map(() => word));
    text = parts.join('|');
  }
  return found;
}

/** The page has the seeded issues, each with its one word, and does not scroll sideways. */
async function check(page: Page, rowOf: (id: string) => Locator, seeds: readonly Seed[], picture: string): Promise<void> {
  for (const { id, word } of seeds) {
    await expect(rowOf(id), id).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => wordsIn(rowOf(id)), { message: `${picture}: ${id}` }).toEqual([word]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${picture} scrolls sideways`).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${PICTURES}/${picture}.png`, animations: 'disabled' });
}

for (const width of [390, 1440]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 1000 } });

    test('Home', async ({ page }) => {
      await open(page, `/command-deck/${PROJECT}`);
      await check(page, (id) => page.locator(`[data-testid="pipeline-row"][data-issue-id="${id}"] [data-cell="status"]`), STARTED, `home-${width}`);
      for (const { id, reason } of STOPPED) await expect(page.locator(`[data-testid="pipeline-row"][data-issue-id="${id}"] [data-cell="status"]`)).toContainText(`Building: ${reason}`);
      await check(page, (id) => page.locator(`[data-testid="backlog-row"][data-issue-id="${id}"] [data-cell="status"]`), TO_START, `home-${width}`);
    });

    test('Work', async ({ page }) => {
      await open(page, '/work/list');
      const row = (id: string) => page.locator(`[data-component="issue-row"][data-issue-id="${id}"]`);
      await check(page, row, STARTED, `work-${width}`);
      // The List has also what is not started (PAN-8035).
      if (width === 390) await page.getByTestId('work-filters-toggle').click();
      await page.getByTestId('work-phase-planned').click();
      await check(page, row, [SEEDS[1]!], `work-${width}-planned`);
      await page.getByTestId('work-phase-not-started').click();
      await check(page, row, [SEEDS[0]!], `work-${width}-not-started`);
    });

    test('Loop', async ({ page }) => {
      await open(page, '/work/loop');
      const row = (id: string) => page.locator(`[data-testid="loop-issue-row"][data-issue="${id}"]`);
      if (width === 390) await page.getByRole('tab', { name: /^Issues/ }).click();
      for (const { id, reason } of STOPPED) await expect(row(id)).toContainText(reason!);
      await check(page, row, STOPPED, `loop-${width}`);
    });

    test('Board, and a hover card', async ({ page }) => {
      await open(page, '/work/board');
      const card = (id: string) => page.getByTestId(`issue-card-${id}`);
      await check(page, card, SEEDS, `board-${width}`);
      for (const { id, title, word } of [SEEDS[2]!, SEEDS[4]!]) {
        await card(id).getByText(title).hover();
        const peek = page.locator('[data-component="issue-peek"]');
        await expect(peek).toContainText(id);
        await expect(peek.getByTestId('issue-peek-state')).toHaveText(word);
        await page.screenshot({ path: `${PICTURES}/hover-card-${width}.png`, animations: 'disabled' });
        await page.mouse.move(1, 1);
        await expect(peek).toHaveCount(0);
      }
    });

    test('Backlog', async ({ page }) => {
      await open(page, '/backlog');
      await check(page, (id) => page.locator(`[data-testid="backlog-row"][data-issue-id="${id}"] [data-cell="status"]`), TO_START, `backlog-${width}`);
    });

    test('the issue', async ({ page }) => {
      for (const seed of [SEEDS[1]!, SEEDS[3]!, SEEDS[4]!]) {
        await open(page, `/issues/${seed.id}`);
        await check(page, () => page.getByTestId('drawer-state-badge').first(), [seed], `issue-${seed.derived.state}-${width}`);
      }
    });
  });
}
