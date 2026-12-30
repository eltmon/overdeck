/**
 * PAN-6979, PAN-8029: a ticket over several repositories in a real browser. The issue shows them in its tab
 * "Repositories", in the drawer and on the full page, in light and dark at 1440 and 390 px; the old addresses of the
 * ticket page open the issue; and the left column's Workspaces section and All workspaces list the tickets. The fixture
 * has three repositories (home api, members web and deploy on ABC-123-* branches; one merged, one open with failing
 * checks, one open and approved).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live dashboard on :3011)
 * in a fresh browser context per test with no shared storage state. Every API the page reads is mocked here.
 * `npm run build` first: the fixture serves the built frontend from `dist`. With PAN_8029_SCREENSHOTS=1 the pictures
 * go to docs/screenshots/pan-8029/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

const HOME = '/w/api/workspaces/feature-abc-123';

const registeredProjects = [
  { key: 'api', name: 'api', path: '/w/api', githubRepo: 'acme/api', issuePrefixes: ['ABC'] },
  { key: 'web', name: 'web', path: '/w/web' },
  { key: 'deploy', name: 'deploy', path: '/w/deploy' },
  { key: 'ledger', name: 'ledger', path: '/w/ledger' },
];

function registryRow(id: string, issueId: string, title: string, extra: Record<string, unknown>) {
  return { id, projectId: 'api', kind: 'issue', origin: 'pipeline', name: `feature-${issueId.toLowerCase()}`, issueId, isFavorite: false, isArchived: false, title, lastAccessedAt: Date.now(), memoryPhase: null, projectName: 'api', ...extra };
}

const PR = { url: 'https://github.com/acme/api/pull/412', number: 412, state: 'open', reviewState: 'review-requested', checks: 'red', mergeable: false };
const issues: SeededIssue[] = [
  { id: 'ABC-123', title: 'Apple Pay at checkout', issue: { state: 'in_review', status: 'In Review', source: 'jira', assignee: { name: 'ada' }, url: 'https://acme.atlassian.net/browse/ABC-123', description: 'A buyer can pay with Apple Pay at checkout.' }, derived: { state: 'in-review', pr: PR } as SeededIssue['derived'] },
  { id: 'ABC-118', title: 'Round tax per line item', issue: { state: 'in_review', description: 'Each line of an invoice rounds its own tax.' } },
  { id: 'ABC-140', title: 'Send receipts from the ledger', issue: { hasPlan: true, description: 'The ledger sends the receipt.' }, derived: { state: 'planned', planWritten: true } as SeededIssue['derived'] },
];

const registry = [
  registryRow('ws-acme', 'ABC-123', 'Apple Pay at checkout', {
    memberProjects: ['api', 'web', 'deploy'],
    pipeline: { state: 'in-review', landedCount: 1, requiredCount: 3, pr: { checks: 'red', reviewState: 'review-requested', mergeable: false, merged: false } },
  }),
  registryRow('ws-refund', 'ABC-130', 'Retry failed refund webhooks', { projectId: 'ledger', memberProjects: ['ledger', 'api'], lastAccessedAt: Date.now() - 120_000, pipeline: { state: 'working', landedCount: 0, requiredCount: 2, agentLive: true } }),
  registryRow('ws-tax', 'ABC-118', 'Round tax per line item', { lastAccessedAt: Date.now() - 86_400_000, pipeline: { state: 'in-review', pr: { checks: 'pending', reviewState: 'review-requested', mergeable: null, merged: false } } }),
  // In one project, so no section lists them. No tracker knows the last two, and no project has the prefix XYZ.
  registryRow('ws-receipts', 'ABC-140', 'Send receipts from the ledger', {}),
  registryRow('ws-kept', 'ABC-404', 'Refund fees of closed shops', {}),
  registryRow('ws-orphan', 'XYZ-9', 'Move the old invoices', {}),
];

function member(key: string, extra: Record<string, unknown>) {
  return { key, isHome: false, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: 'b', head: 'h', prUrl: null, adopted: true, path: `${HOME}/.members/${key}/feature-abc-123`, repo: `/w/${key}`, blockers: [], ...extra };
}

const members = {
  issueId: 'ABC-123',
  home: 'api',
  landedCount: 1,
  requiredCount: 3,
  blockers: [],
  members: [
    member('api', {
      isHome: true, adopted: false, branch: 'feature/abc-123', path: HOME,
      comparison: { base: 'b', head: 'h', files: 7, additions: 214, deletions: 38 },
      pr: { url: 'https://github.com/acme/api/pull/412', number: '412', state: 'open', checks: 'failing', review: 'review-requested', mergeable: false },
      blockers: [{ kind: 'pr-checks', message: 'api PR checks are failing' }],
    }),
    member('web', {
      branch: 'ABC-123-payment-sheet',
      comparison: { base: 'b', head: 'h', files: 5, additions: 402, deletions: 61 },
      pr: { url: 'https://github.com/acme/web/pull/1288', number: '1288', state: 'open', checks: 'passing', review: 'approved', mergeable: true },
    }),
    member('deploy', {
      branch: 'ABC-123-applepay-secrets', merge: 'merged',
      comparison: { base: 'b', head: 'h', files: 3, additions: 48, deletions: 2 },
      pr: { url: 'https://github.com/acme/deploy/pull/77', number: '77', state: 'merged', checks: 'passing', review: 'approved', mergeable: null },
    }),
  ],
};

/** Planned over two repositories; nobody has started. */
const plannedMembers = {
  issueId: 'ABC-140', home: 'api', landedCount: 0, requiredCount: 2, blockers: [],
  members: [
    member('api', { isHome: true, adopted: false, branch: 'feature/abc-140', path: '/w/api/workspaces/feature-abc-140', comparison: { base: 'b', head: 'b', files: 0, additions: 0, deletions: 0 } }),
    member('ledger', { adopted: false, branch: 'feature/abc-140', path: '/w/api/workspaces/feature-abc-140/.members/ledger/feature-abc-140', comparison: { base: 'b', head: 'b', files: 0, additions: 0, deletions: 0 } }),
  ],
};

const DIFF = `diff --git a/src/pay.ts b/src/pay.ts
--- a/src/pay.ts
+++ b/src/pay.ts
@@ -1,2 +1,2 @@
-export const wallets = [];
+export const wallets = ['apple-pay'];
 export const cards = ['visa'];
`;

const conversations = [
  { id: 1, name: 'conv-token', title: 'Apple Pay token handler and merchant validation', tmuxSession: 'conv-token', status: 'active', cwd: HOME, issueId: 'ABC-123', createdAt: new Date().toISOString(), endedAt: null, lastAttachedAt: null, sessionAlive: true, isWorking: true, harness: 'claude-code', model: 'claude-opus-5-5' },
  { id: 2, name: 'conv-sheet', title: 'Payment sheet in storefront', tmuxSession: 'conv-sheet', status: 'ended', cwd: `${HOME}/.members/web/feature-abc-123`, issueId: null, createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), endedAt: null, lastAttachedAt: null, sessionAlive: false, harness: 'codex', model: 'gpt-5.6' },
  { id: 3, name: '@studio-env/20261220-0001', title: 'Terraform: Apple Pay merchant secrets', tmuxSession: 'x', status: 'active', cwd: '/Users/me/deploy', issueId: 'ABC-123', origin: 'linked', machineLabel: 'studio.local', machineState: 'online', createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), endedAt: null, lastAttachedAt: null, sessionAlive: false, harness: 'claude-code', model: 'claude-sonnet-5-5' },
];

const ticketWork = {
  key: 'ABC-123',
  home: { projectKey: 'api' },
  commitMessageScope: 'candidate-prs',
  projects: [
    { projectKey: 'api', repoKey: 'api', forge: 'github', repository: 'acme/api', truncated: false, branchesWithoutPr: [], prs: [
      { number: 412, url: 'https://github.com/acme/api/pull/412', title: 'ABC-123: Apple Pay token handler', state: 'open', headRef: 'feature/abc-123', headSha: 'a', baseRef: 'main', isCrossRepository: false, matchedBy: ['branch', 'title'] },
    ] },
    { projectKey: 'ledger', repoKey: 'ledger', forge: 'github', repository: 'acme/ledger', truncated: false, branchesWithoutPr: ['ABC-123-ledger-wip'], prs: [
      { number: 55, url: 'https://github.com/acme/ledger/pull/55', title: 'Record Apple Pay refunds', state: 'open', headRef: 'ABC-123-refunds', headSha: 'b', baseRef: 'main', isCrossRepository: false, matchedBy: ['body'] },
    ] },
  ],
};

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
// One dashboard per worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

type Theme = 'light' | 'dark';
type Size = 'drawer' | 'page';
interface OpenOptions { theme?: Theme; width?: number; mode?: 'simple' | 'advanced'; membersJson?: unknown; membersFail?: 500 | 502 | 'refused'; feed?: boolean }

/** A new browser context with the fixture behind it, on `address`. */
async function open(browser: Browser, address: string, { theme = 'light', width = 1440, mode = 'advanced', membersJson = members, membersFail, feed = false }: OpenOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 1000 } });
  const page = await context.newPage();
  await page.addInitScript(({ theme: t, mode: m, feed: f, entry }) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck:ui-mode', m);
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', String(f));
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { theme, mode, feed, entry: snapshotEntry(issues) });
  await openOnIssues(page, ['', '__all-projects__', 'api', 'web', 'ledger'], { workspacesOpen: true });
  // The event stream of a server that has these issues and sends nothing more.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
    ws.onMessage((raw) => {
      for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
        const succeed = (value: unknown) => ws.send(JSON.stringify({ requestId: String(frame['id']), _tag: 'Exit', exit: { _tag: 'Success', value } }));
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (frame['_tag'] === 'Request' && frame['tag'] === WS_METHODS.getSnapshot) succeed(snapshotEntry(issues).data);
        if (frame['_tag'] === 'Request' && frame['tag'] === WS_METHODS.replayEvents) succeed([]);
      }
    });
  });
  await pollStatusRoutes(page);
  await pollNeedsYouRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: registeredProjects }));
  await page.route(/\/api\/workspace-registry(\?.*)?$/, (route) => route.fulfill({ json: { workspaces: registry } }));
  await page.route(/\/api\/workspace-registry\/ws-[a-z]+$/, (route) => {
    const row = registry.find((entry) => entry.id === new URL(route.request().url()).pathname.split('/').pop())!;
    return route.fulfill({ json: { id: row.id, projectId: 'api', kind: 'issue', name: row.name, path: `/w/api/workspaces/${row.name}`, issueId: row.issueId, layoutConfig: null, title: row.title, isFavorite: false } });
  });
  await page.route(/\/api\/issues\/(ABC-404|ABC-999|XYZ-9)$/, (route) => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.route(/\/api\/issues\/[A-Z]+-\d+\/members$/, (route) => {
    if (membersFail === 'refused') return route.abort('connectionrefused');
    if (membersFail) return route.fulfill({ status: membersFail, json: { error: 'no answer' } });
    const issueId = new URL(route.request().url()).pathname.split('/')[3];
    return route.fulfill({ json: issueId === 'ABC-123' ? membersJson : issueId === 'ABC-140' ? plannedMembers : { issueId, home: 'api', members: [] } });
  });
  await page.route(/\/api\/issues\/[A-Z]+-\d+\/conversations$/, (route) => route.fulfill({ json: { conversations: [] } }));
  await page.route(/\/api\/tickets\/[A-Z]+-\d+\/work$/, (route) => route.fulfill({ json: { ...ticketWork, key: new URL(route.request().url()).pathname.split('/')[3] } }));
  await page.route('**/api/issues/ABC-123/costs', (route) => route.fulfill({ json: { issueId: 'ABC-123', totalCost: 18.42, totalTokens: 0, sessions: [], byModel: {}, conversations: [] } }));
  await page.route(/\/api\/diffs\/compare\?/, (route) => route.fulfill({ json: new URL(route.request().url()).searchParams.has('file')
    ? { diff: DIFF }
    : { files: [{ path: 'src/pay.ts', additions: 1, deletions: 1 }] } }));
  await page.route(/\/api\/pipeline\/membership\?/, (route) => route.fulfill({ json: {} }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8029');
const shotPath = (file: string) => (process.env['PAN_8029_SCREENSHOTS'] ? path.join(PICTURES, file) : test.info().outputPath(file));
const shot = (target: Page | Locator, file: string) => target.screenshot({ path: shotPath(file), animations: 'disabled' });

const addressOf = (page: Page) => { const url = new URL(page.url()); return url.pathname + url.search; };
const frame = (page: Page, size: Size) => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main'));
const urlOf = (size: Size, issueId: string, tab: string) => (size === 'drawer' ? `/workspaces?issue=${issueId}&tab=${tab}` : `/command-deck/api/${issueId}?tab=${tab}`);
const tabs = (root: Locator) => root.locator('[data-section="DrawerTabs"]');
const gatherPanel = (page: Page) => page.getByTestId('gather-ticket-work');
const LOAD = { timeout: 30_000 };

async function expectMemberStates(root: Locator) {
  await expect(root.getByTestId('ticket-repo-row-api')).toContainText('#412', LOAD);
  await expect(root.getByTestId('ticket-repo-checks-api')).toContainText('Checks failing');
  await expect(root.getByTestId('ticket-repo-review-api')).toContainText('Needs review');
  await expect(root.getByTestId('ticket-repo-merge-api')).toContainText('Blocked by checks');
  await expect(root.getByTestId('ticket-repo-row-web')).toContainText('#1288');
  await expect(root.getByTestId('ticket-repo-review-web')).toContainText('Approved');
  await expect(root.getByTestId('ticket-repo-merge-web')).toContainText('Ready to merge');
  await expect(root.getByTestId('ticket-repo-merge-web')).toContainText('Mergeable');
  await expect(root.getByTestId('ticket-repo-row-deploy')).toContainText('#77');
  await expect(root.getByTestId('ticket-repo-merge-deploy')).toContainText('Merged');
}

/** The document, the frame and the body of the tab do not scroll sideways, and every row ends inside the frame. */
async function fits(page: Page, root: Locator): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(await root.evaluate((element) => {
    const right = element.getBoundingClientRect().right;
    const wide = [element, ...element.querySelectorAll('[data-component="issue-detail"], [data-testid="repositories-tab"]')].filter((part) => part.scrollWidth > part.clientWidth + 1);
    const outside = [...element.querySelectorAll('[data-testid^="ticket-repo-"], [data-testid="ticket-merge-status"], [data-testid="gather-ticket-work"]')].filter((part) => part.getBoundingClientRect().right > right + 0.5);
    return [...wide, ...outside].map((part) => part.outerHTML.slice(0, 120));
  })).toEqual([]);
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    for (const size of ['page', 'drawer'] as const) {
      test(`the tab Repositories in the ${size} at ${width} px (${theme})`, async ({ browser }) => {
        const page = await open(browser, urlOf(size, 'ABC-123', 'repositories'), { theme, width });
        const root = frame(page, size);
        await expectMemberStates(root);
        await expect(root.getByTestId('ticket-merge-summary')).toHaveText('1 of 3 PRs merged');
        await expect(root.getByTestId('status-narrative')).toContainText('review');
        await expect(tabs(root).getByRole('tab', { name: 'Repositories' })).toHaveAttribute('aria-selected', 'true');
        await fits(page, root);
        await shot(page, `repositories-${size}-${width}-${theme}.png`);

        // A row opens to its files, and a file to its diff.
        const row = root.getByTestId('ticket-repo-row-web');
        await row.getByRole('button', { name: '5 files' }).click();
        await row.getByRole('button', { name: /src\/pay\.ts/ }).click();
        await expect(row).toContainText('apple-pay');
        await row.scrollIntoViewIfNeeded();
        await fits(page, root);
        await shot(page, `changed-files-${size}-${width}-${theme}.png`);
        await page.context().close();
      });
    }
  }
}

test('the full page keeps every state beside the default left side and the Activity feed at 1440 px (PAN-7480)', async ({ browser }) => {
  const page = await open(browser, urlOf('page', 'ABC-123', 'repositories'), { feed: true });
  await expectMemberStates(frame(page, 'page'));
  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await fits(page, frame(page, 'page'));
  await page.context().close();
});

test('a planned issue over two repositories has the tab under its one Start button', async ({ browser }) => {
  const page = await open(browser, urlOf('page', 'ABC-140', 'repositories'));
  const root = frame(page, 'page');
  await expect(root.getByTestId('issue-top-band').getByRole('button', { name: 'Start work' })).toBeEnabled(LOAD);
  await expect(root.getByRole('button', { name: 'Start work' })).toHaveCount(1);
  await expect(root.getByTestId('ticket-workspace-empty')).toContainText('2 repositories');
  await shot(page, 'planned-page-1440-light.png');
  await page.context().close();
});

test('an issue in one repository has no such tab, and its Overview has what the ticket page told', async ({ browser }) => {
  const page = await open(browser, urlOf('drawer', 'ABC-118', 'repositories'));
  const root = frame(page, 'drawer');
  await expect(root.getByTestId('drawer-tab-panel-overview')).toBeVisible(LOAD);
  await expect(tabs(root).getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  await expect(tabs(root).getByRole('tab', { name: 'Repositories' })).toHaveCount(0);
  await expect(root.getByTestId('drawer-details-belongs')).toContainText('Assignee: Unassigned');

  // The gather button is far down; the panel opens in view.
  await root.getByTestId('issue-gather-prs').click();
  await expect(gatherPanel(page)).toBeInViewport();
  await expect(gatherPanel(page).getByTestId('gather-pick-ledger-55')).not.toBeChecked();
  expect(addressOf(page)).toBe('/workspaces?issue=ABC-118&tab=gather');
  await expect(tabs(root).getByRole('tab', { name: 'Repositories' })).toHaveCount(0);
  await shot(page, 'one-repository-gather-drawer-1440-light.png');
  await gatherPanel(page).getByRole('button', { name: 'Close' }).or(gatherPanel(page).getByRole('button', { name: 'Cancel' })).first().click();
  await expect(gatherPanel(page)).toHaveCount(0);
  await page.context().close();
});

test('the gather panel from the tab: nothing is preselected, one pick per project', async ({ browser }) => {
  const page = await open(browser, urlOf('page', 'ABC-123', 'repositories'), { width: 390, theme: 'dark' });
  const root = frame(page, 'page');
  await root.getByTestId('ticket-gather-prs').click(LOAD);
  await expect(gatherPanel(page).getByTestId('gather-results')).toBeVisible();
  await expect(gatherPanel(page)).toBeInViewport();
  await expect(gatherPanel(page).getByTestId('gather-pick-api-412')).toBeChecked();
  await expect(gatherPanel(page).getByTestId('gather-pick-api-412')).toBeDisabled();
  await expect(gatherPanel(page).getByTestId('gather-pick-ledger-55')).not.toBeChecked();
  await expect(gatherPanel(page)).toContainText('ABC-123-ledger-wip');
  await fits(page, root);
  await shot(page, 'gather-page-390-dark.png');
  await page.context().close();
});

for (const mode of ['advanced', 'simple'] as const) {
  test(`the old addresses open the issue in ${mode} mode, and Back does not return to them`, async ({ browser }) => {
    const page = await open(browser, '/workspaces', { mode });
    await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toBeVisible(LOAD);
    await page.goto(`${dashboard.baseUrl}/workspace/ws-acme`, { waitUntil: 'domcontentloaded' });
    await expectMemberStates(frame(page, 'page'));
    expect(addressOf(page)).toBe('/command-deck/api/ABC-123?tab=repositories');
    await page.goBack();
    await expect.poll(() => addressOf(page)).toBe('/workspaces');

    for (const address of ['/workspace/ticket:abc-118', '/workspace/ticket%3AABC-118']) {
      await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
      await expect(gatherPanel(page)).toBeInViewport(LOAD);
      expect(addressOf(page)).toBe('/command-deck/api/ABC-118?tab=gather');
      await expect(page.locator('main').getByTestId('drawer-tab-panel-overview')).toBeAttached();
    }
    await page.context().close();
  });
}

test('a ticket that no tracker knows still opens, with the title of its workspace', async ({ browser }) => {
  const page = await open(browser, '/workspace/ticket:ABC-404');
  await expect(page.locator('main').getByRole('heading', { name: 'Refund fees of closed shops' })).toBeVisible(LOAD);
  await expect(gatherPanel(page)).toBeInViewport();
  await shot(page, 'unknown-ticket-page-1440-light.png');

  // No project has the prefix: the drawer over All workspaces, not over an empty page.
  await page.goto(`${dashboard.baseUrl}/workspace/ws-orphan`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('issue-drawer').getByRole('heading', { name: 'Move the old invoices' })).toBeVisible(LOAD);
  await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toBeVisible();
  await page.context().close();
});

test('the palette opens the gather panel in the drawer, also for a ticket with no workspace yet (PAN-7144)', async ({ browser }) => {
  const page = await open(browser, '/workspaces');
  await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toBeVisible(LOAD);
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('Search commands, issues, conversations, memory…').fill('gather abc-999');
  await page.getByText('Gather PRs from other projects for ABC-999').click();
  await expect(page.getByTestId('issue-drawer').getByTestId('gather-pick-ledger-55')).toBeVisible();
  expect(addressOf(page)).toBe('/workspaces?issue=ABC-999&tab=gather');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
  await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toBeVisible();
  await page.context().close();
});

const MEMBERS_READ = /\/api\/issues\/[A-Z]+-\d+\/members$/;
for (const membersFail of [500, 502, 'refused'] as const) {
  test(`a page that cannot read the repositories says so and does not ask without a pause (${membersFail})`, async ({ browser }) => {
    const addresses = [urlOf('drawer', 'ABC-123', 'repositories'), urlOf('page', 'ABC-123', 'gather'), '/workspace/ws-tax'];
    await Promise.all(addresses.map(async (address, index) => {
      const page = await open(browser, address, { membersFail });
      const reads: string[] = [];
      page.on('request', (request) => { if (MEMBERS_READ.test(request.url())) reads.push(request.url()); });
      await expect(page.getByTestId('ticket-members-error')).toContainText("repositories, so its PRs and merge status are not shown.", LOAD);
      await expect(tabs(page.locator('body')).getByRole('tab', { name: 'Repositories' })).toHaveAttribute('aria-selected', 'true');
      const before = reads.length;
      await page.waitForTimeout(5_000);
      // The loop made about 100 a second. One more is the pause of 30 seconds that ends in this time.
      expect(reads.length - before, address).toBeLessThanOrEqual(1);
      expect(reads.length, address).toBeLessThanOrEqual(3);
      if (membersFail === 500 && index === 0) await shot(page, 'failed-read-drawer-1440-light.png');
      const pressed = reads.length;
      await page.getByTestId('ticket-members-retry').click();
      await expect.poll(() => reads.length).toBe(pressed + 1);
      await page.context().close();
    }));
  });
}

test('a conversation of a linked machine says where it runs, and opens there', async ({ browser }) => {
  for (const [width, theme] of [[1440, 'light'], [390, 'dark']] as const) {
    const page = await open(browser, urlOf('drawer', 'ABC-123', 'conversation'), { width, theme });
    await page.getByTestId('issue-session-@studio-env/20261220-0001').click(LOAD);
    await expect(page.getByTestId('linked-machine-notice')).toContainText('This conversation runs on studio, a linked machine. You can read it here.');
    await fits(page, frame(page, 'drawer'));
    await shot(page, `linked-machine-drawer-${width}-${theme}.png`);
    await page.getByRole('button', { name: 'Open on studio' }).click();
    await expect.poll(() => addressOf(page)).toContain('/conv/@studio-env/20261220-0001');
    await page.context().close();
  }
});

for (const width of [1440, 390]) {
  test(`the tab Conversation lists what ran in a checkout and on a linked machine at ${width} px`, async ({ browser }) => {
    const page = await open(browser, urlOf('drawer', 'ABC-123', 'conversation'), { width });
    const list = page.getByTestId('issue-session-list');
    await expect(list.getByTestId('issue-session-conv-token')).toContainText('Linked to this issue', LOAD);
    await expect(list.getByTestId('issue-session-conv-token')).toHaveAttribute('aria-current', 'true');
    await expect(list.getByTestId('issue-session-conv-sheet')).toContainText('Ran in the web checkout');
    await expect(list.getByTestId('issue-session-@studio-env/20261220-0001')).toContainText('On studio · names ABC-123');
    await expect(page.getByTestId('ticket-link-conversation')).toBeVisible();
    await fits(page, frame(page, 'drawer'));
    await shot(page, `conversation-drawer-${width}-light.png`);
    // A narrow drawer scrolls to the whole composer under the list.
    const send = page.getByTestId('issue-drawer').getByRole('button', { name: /^send/i }).last();
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport({ ratio: 1 });
    if (width === 390) await shot(page, `conversation-composer-drawer-${width}-light.png`);
    await page.context().close();
  });
}

test('"Terminal and plan" from Overview and from a Workspaces row opens the workspace view, and its Back opens the issue', async ({ browser }) => {
  const page = await open(browser, urlOf('drawer', 'ABC-123', 'overview'));
  await page.getByTestId('issue-terminal-and-plan').click(LOAD);
  await expect(page.getByTestId('workspace-view')).toBeVisible();
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
  expect(addressOf(page)).toBe('/workspace/ws-acme?view=tools');
  // Its row in the left column is current while it is on screen.
  const row = page.getByTestId('sidebar-workspaces').getByTestId('sidebar-ticket-workspace-ws-acme');
  await expect(row).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('workspace-view-back').click();
  await expectMemberStates(frame(page, 'page'));
  expect(addressOf(page)).toBe('/command-deck/api/ABC-123?tab=repositories');

  await page.getByRole('button', { name: 'Open terminal and plan of ABC-123' }).first().click();
  await expect(page.getByTestId('workspace-view')).toBeVisible();
  expect(addressOf(page)).toBe('/workspace/ws-acme?view=tools');
  await page.context().close();
});

for (const theme of ['light', 'dark'] as const) {
  test(`the Workspaces section of the left column at 1440 and 390 px (${theme})`, async ({ browser }) => {
    const page = await open(browser, '/workspaces', { theme });
    const section = page.getByTestId('sidebar-workspaces');
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toContainText('3 repos · 1 of 3 merged', LOAD);
    await expect(section.getByTestId('sidebar-ticket-signal-ws-acme')).toHaveText('In review, a test failed');
    await expect(section.getByTestId('sidebar-ticket-signal-ws-refund')).toHaveText('Building');
    await expect(section.getByTestId('sidebar-all-workspaces')).toHaveText('All workspaces · 2 active');
    // PAN-7144: an ordinary ticket is not in the Workspaces section.
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-tax')).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.dispatchEvent(new Event('overdeck:open-left-column')));
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toBeVisible();
    await page.context().close();
  });
}

test('the All workspaces page and one-project mode (light, 1440 px)', async ({ browser }) => {
  const page = await open(browser, '/resources');
  const section = page.getByTestId('sidebar-workspaces');
  await section.getByTestId('sidebar-all-workspaces').click(LOAD);
  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(page.getByTestId('ticket-workspaces-tab-active')).toHaveText('Active · 2');
  await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toContainText('In review');

  // One-project mode: only the tickets that include ledger, under its caption.
  await page.goto(`${dashboard.baseUrl}/command-deck/ledger`, { waitUntil: 'domcontentloaded' });
  await expect(section.getByTestId('sidebar-workspaces-caption')).toHaveText('Workspaces that include ledger');
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-refund')).toBeVisible();
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toHaveCount(0);
  await page.context().close();
});

test('the All workspaces page at 390 px (dark)', async ({ browser }) => {
  const page = await open(browser, '/workspaces', { theme: 'dark', width: 390 });
  await expect(page.getByTestId('ticket-workspaces-card-ws-acme')).toContainText('1 of 3', LOAD);
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth)).toBe(0);
  await page.context().close();
});

test('a gathered ticket whose tracker runs its own workflow shows its status beside the merged PRs (dark, 1440 px)', async ({ browser }) => {
  const merged = { ...members, landedCount: 3, trackerOwnsStatus: true, members: members.members.map((row) => ({ ...row, blockers: [], merge: 'merged', pr: { ...row.pr, state: 'merged', checks: 'passing' } })) };
  const page = await open(browser, urlOf('page', 'ABC-123', 'repositories'), { theme: 'dark', membersJson: merged });
  await expect(page.getByTestId('ticket-merge-summary')).toHaveText('All 3 PRs merged.', LOAD);
  await expect(page.getByTestId('ticket-tracker-status')).toContainText('status:');
  await expect(page.getByTestId('ticket-merge-footnote')).toContainText('Overdeck does not close ABC-123');
  await expect(page.getByTestId('ticket-gather-prs')).toHaveCount(0);
  await page.context().close();
});
