/**
 * PAN-8573: the held rows of Backlog and Project Home are filled from the first draw: ID, title and word come from the
 * live states, else from what this browser remembers, and then they are dimmed. No row moves when the answers come.
 *
 * On an isolated dashboard with a browser context of its own. `npm run build` first. PAN8573_PICTURES=before|after
 * writes docs/screenshots/pan-8573/<page>-<width>-<before|after>.png; `before`, for a build of main, tests nothing.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { expectStill, holdAnswers, topsOf, type Answer, type HeldPage } from './fixtures/held-page.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.describe.configure({ mode: 'parallel' });
test.setTimeout(120_000);
test.use({ timezoneId: 'UTC' });

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8573');
const PICTURE = process.env.PAN8573_PICTURES;
const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * 60 * 60_000).toISOString();
const PROJECT = 'overdeck';
const SOON = { timeout: 30_000 };

const pr = (number: number, reviewState: string) => ({ url: `https://github.test/pull/${number}`, number, reviewState, checks: 'green', mergeable: true });
/** `word`: what the derived state says alone. The ranking lacks PAN-34, and only the session trees say that it has no agent. */
const RUNNING = [
  { id: 'PAN-31', title: 'Keep the merge queue moving while one shard retries', word: 'Building', state: { state: 'working', agentLive: true } },
  { id: 'PAN-32', title: 'Show the size of a download before it starts', word: 'In review', state: { state: 'in-review', pr: pr(32, 'none') } },
  { id: 'PAN-33', title: 'Sort the project list by name', word: 'Approved, waits for the merge', state: { state: 'ready', pr: { ...pr(33, 'approved'), approvedAtHead: true } } },
  { id: 'PAN-34', title: 'Retry the merge train after a red required check', word: 'Building', state: { state: 'working', updatedAt: ago(72) } },
];
const UNRANKED = 'PAN-34';
const WAITING = [
  { id: 'PAN-41', title: 'Group the release notes by area' },
  { id: 'PAN-42', title: 'Explain why a conversation is waiting' },
];
const ALL = [...RUNNING, ...WAITING];

const SEQUENCE = {
  nodes: ALL.filter(({ id }) => id !== UNRANKED).map(({ id, title }, index) => ({
    issueId: id, title, rank: index + 1, place: index + 1, line: index + 1, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - index,
    condition: 'ok', dependsOn: [], effectiveZones: [], suggestedZones: [], why: '', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
    state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' },
  })),
  edges: [], zones: [], unranked: [], project: PROJECT, autoPickupBacklog: false, slots: { inUse: 1, free: 3 },
};
const SNAPSHOT = {
  sequence: 1, timestamp: new Date(NOW).toISOString(), specialists: [], backendPanes: [], agents: [],
  derivedIssueStates: [...RUNNING.map(({ id, state }) => ({ issueId: id, ...state })), ...WAITING.map(({ id }) => ({ issueId: id, state: 'planned' }))],
  issues: ALL.map(({ id, title }) => ({
    id, identifier: id, title, createdAt: ago(200), updatedAt: ago(5), status: 'Todo', state: 'todo', priority: 3, labels: [], url: `https://github.test/issues/${id.slice(4)}`, source: 'github',
  })),
};
const FEATURES = ALL.map(({ id, title }) => ({
  issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'Todo', createdAt: ago(200),
  agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
}));
/** The first minute after a start of the server: the project is not scanned yet. */
const NOT_SCANNED = { issues: [], scan: { complete: false, projects: { [PROJECT]: { state: 'waiting' } } } };
const session = (id: string, presence: string, hours: number) => ({
  issueId: id, sessions: [{ type: 'work', sessionId: `agent-${id.toLowerCase()}`, model: 'claude-opus-5-5', startedAt: ago(hours), ...(presence === 'ended' ? { endedAt: ago(hours) } : {}), duration: 300, presence, status: presence === 'ended' ? 'stopped' : 'running' }],
});

/** The list of "Needs you" as the server sends it. Home has one decision. */
const needsYou = (...list: object[]) => ({ revision: 1, unanswered: [], ages: {}, feeds: { pendingInput: [], agentRequests: { requests: [] }, questions: { questions: [], endedIds: [] }, fleet: { machines: [], unreachable: [] } }, list });

type Name = 'project list' | 'sequence' | 'snapshot' | 'feeds';

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function open(page: Page, snapshot: object = SNAPSHOT): Promise<HeldPage<Name>> {
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript((cache) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { data: snapshot, timestamp: SNAPSHOT.timestamp, issuesStripped: false });
  const fixed: readonly (readonly [string, unknown])[] = [
    ['**/api/registered-projects', [{ key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'] }]],
    ['**/api/orders*', { books: [] }],
    ['**/api/backlog/sequencer-status*', { running: false, total: 0, processed: 0, startedAt: null }],
    ['**/api/conversations', []],
    ['**/api/conversations?*', []],
    ['**/api/conversations/pending-input', []],
    ['**/api/session-trees*', { trees: [{ projectKey: PROJECT, features: [session('PAN-31', 'active', 1), session('PAN-34', 'ended', 72)] }] }],
    ['**/api/sync-status', { needed: false, banner: false }],
    ['**/api/merge-train/board*', { masterEnabled: false, projects: [] }],
    // The isolated dashboard would answer with the costs and the programs of this computer.
    ['**/api/costs/summary*', { week: { totalCost: 12 }, today: { totalCost: 3 } }],
    ['**/api/prerequisites*', {
      platform: 'linux', allRequiredFound: true, checks: [], auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
      backend: { name: 'herdr', available: true, reason: null }, memory: { availableGb: 31.2, warnGb: 4, low: false },
    }],
  ];
  for (const [address, json] of fixed) await page.route(address, (route) => route.fulfill({ json }));
  await pollStatusRoutes(page);
  return holdAnswers<Name>(page, {
    'project list': { url: /\/api\/issues\/resource-allocated(\?|$)/, body: FEATURES },
    sequence: { url: /\/api\/backlog\/sequence(\?|$)/, body: SEQUENCE },
    snapshot: { snapshot },
    feeds: { url: /\/api\/needs-you\/feeds(\?|$)/, body: needsYou() },
  } satisfies Record<Name, Answer>);
}
/** The browser kept no snapshot, as when it is too large for its storage. */
const withoutCache = (page: Page) => page.addInitScript(() => localStorage.removeItem('pan-snapshot-cache-v1'));

const LANE_ROW = '[data-testid="pipeline-row"]';
const row = (page: Page, id: string) => page.locator(`${LANE_ROW}[data-issue-id="${id}"]`);
const tops = (page: Page) => topsOf(page, LANE_ROW, 'data-issue-id');
const laneHeads = (page: Page) => page.locator('[data-phase-group] > :first-child').allTextContents();
const word = (page: Page, id: string) => row(page, id).locator('[data-cell="status"] b');

async function shot(page: Page, name: string): Promise<void> {
  if (!PICTURE) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(PICTURES, `${name}-${page.viewportSize()!.width}-${PICTURE}.png`), animations: 'disabled' });
}
/** Everything is read, and the true lanes show. */
async function settled(page: Page): Promise<void> {
  await expect(page.locator('[data-phase-group="stalled"]').locator(`[data-issue-id="${UNRANKED}"]`)).toBeVisible(SOON);
  await expect(page.locator(LANE_ROW)).toHaveCount(RUNNING.length);
  await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length);
  await expect(page.getByTestId('list-changes')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}
const lanesDrawn = (page: Page) => expect(page.locator('[data-phase-group]')).toHaveCount(RUNNING.length, SOON);

const PAGES = [
  { name: 'backlog', address: () => `${dashboard.baseUrl}/backlog` },
  { name: 'project-home', address: () => `${dashboard.baseUrl}/command-deck/${PROJECT}` },
] as const;

for (const { name, address } of PAGES) {
  for (const width of [1440, 390]) {
    test(`${name}, ${width} px: with the sequence last, each row has its ID, title and word before it`, async ({ page }) => {
      if (PICTURE === 'before') return;
      await page.setViewportSize({ width, height: 1000 });
      const held = await open(page);
      await held.load(address(), []);
      await settled(page);

      await held.load(address(), ['sequence']);
      await lanesDrawn(page);
      for (const issue of RUNNING) {
        await expect(row(page, issue.id).locator('[data-cell="id"]')).toHaveText(issue.id);
        await expect(row(page, issue.id).locator('[data-cell="title"]')).toHaveText(issue.title);
        await expect(row(page, issue.id)).not.toHaveAttribute('data-kept');
        // Project Home knows the sessions, so its word for the issue without an agent says more.
        if (name === 'backlog') await expect(word(page, issue.id)).toHaveText(issue.word);
        else await expect(word(page, issue.id)).not.toBeEmpty();
      }
      const before = await tops(page);
      await held.release('sequence');
      await settled(page);
      expectStill(before, await tops(page), `${name}, sequence last, ${width} px`);
    });

    test(`${name}, ${width} px: with nothing live yet, each row is dimmed and says what this browser last showed`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      const held = await open(page);
      await held.load(address(), []);
      await settled(page);
      const words = new Map<string, string>();
      for (const { id } of RUNNING) words.set(id, await word(page, id).innerText());

      await withoutCache(page);
      // Project Home draws no lane without the project list, and that list lacks the issues until the scan.
      if (name === 'project-home') held.say('project list', NOT_SCANNED);
      await held.load(address(), ['snapshot', 'sequence']);
      await lanesDrawn(page);
      await shot(page, name);
      if (PICTURE === 'before') return;

      await expect(page.locator(`${LANE_ROW}[data-kept="true"]`)).toHaveCount(RUNNING.length);
      for (const { id, title } of RUNNING) {
        await expect(row(page, id).locator('[data-cell="id"]')).toHaveText(id);
        await expect(row(page, id).locator('[data-cell="title"]')).toHaveText(title);
        await expect(word(page, id)).toHaveText(words.get(id)!);
      }
      expect((await laneHeads(page)).every((head) => head.endsWith('· –'))).toBe(true);
      const before = await tops(page);

      await held.release('snapshot');
      await expect(page.locator(`${LANE_ROW}[data-kept="true"]`)).toHaveCount(0);
      expectStill(before, await tops(page), `${name}, snapshot last, ${width} px`);
      held.say('project list', FEATURES);
      await held.release('sequence');
      await settled(page);
      expectStill(before, await tops(page), `${name}, snapshot and sequence last, ${width} px`);
    });
  }
}

for (const { name, address } of PAGES) {
  test(`${name}: a press on a dimmed row opens its issue, and one that left its lane counts as a change`, async ({ page }) => {
    if (PICTURE === 'before') return;
    await page.setViewportSize({ width: 1440, height: 1000 });
    const held = await open(page);
    await held.load(address(), []);
    await settled(page);

    await withoutCache(page);
    // PAN-32 was closed in the meantime.
    const withoutClosed = FEATURES.filter(({ issueId }) => issueId !== 'PAN-32');
    held.say('project list', name === 'project-home' ? NOT_SCANNED : withoutClosed);
    held.say('snapshot', { ...SNAPSHOT, derivedIssueStates: SNAPSHOT.derivedIssueStates.filter(({ issueId }) => issueId !== 'PAN-32'), issues: SNAPSHOT.issues.filter(({ id }) => id !== 'PAN-32') });
    await held.load(address(), ['snapshot', 'sequence']);
    await lanesDrawn(page);
    await row(page, 'PAN-33').locator('[data-cell="title"] a').click();
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName('Issue PAN-33');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-drawer')).toBeHidden();

    await row(page, 'PAN-32').hover();
    const before = await tops(page);
    held.say('project list', withoutClosed);
    held.say('sequence', { ...SEQUENCE, nodes: SEQUENCE.nodes.filter(({ issueId }) => issueId !== 'PAN-32') });
    await held.release('snapshot');
    await held.release('sequence');
    await expect(page.getByTestId('list-changes')).toHaveText('1 change · Show', SOON);
    await expect(row(page, 'PAN-32')).toHaveAttribute('data-kept', 'true');
    expectStill(before, await tops(page), `${name}, an issue left`);
    await page.getByTestId('list-changes').click();
    await expect(row(page, 'PAN-32')).toHaveCount(0);
  });
}
