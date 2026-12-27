/**
 * PAN-6979 W6: the ticket workspace UI in a real browser — the left column's
 * Workspaces section and the ticket workspace page — in light and dark at
 * 1440 and 390 px, against a three-repo fixture (home api, members web and
 * deploy on ABC-123-* branches; one merged, one open with failing checks,
 * one open and approved).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) in a fresh browser context per test
 * with no shared storage state. Every API the page reads is mocked here.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Set PAN6979_SCREENSHOT_DIR to keep the screenshots.
 */
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const HOME = '/w/api/workspaces/feature-abc-123';

const registeredProjects = [
  { key: 'api', name: 'api', path: '/w/api' },
  { key: 'web', name: 'web', path: '/w/web' },
  { key: 'deploy', name: 'deploy', path: '/w/deploy' },
  { key: 'ledger', name: 'ledger', path: '/w/ledger' },
];

function registryRow(id: string, issueId: string, title: string, extra: Record<string, unknown>) {
  return { id, projectId: 'api', kind: 'issue', origin: 'pipeline', name: `feature-${issueId.toLowerCase()}`, issueId, isFavorite: false, isArchived: false, title, lastAccessedAt: Date.now(), memoryPhase: null, projectName: 'api', ...extra };
}

const registry = [
  registryRow('ws-acme', 'ABC-123', 'Apple Pay at checkout', {
    memberProjects: ['api', 'web', 'deploy'],
    pipeline: { state: 'in-review', landedCount: 1, requiredCount: 3, pr: { checks: 'red', reviewState: 'review-requested', mergeable: false, merged: false } },
  }),
  registryRow('ws-refund', 'ABC-130', 'Retry failed refund webhooks', { projectId: 'ledger', memberProjects: ['ledger', 'api'], lastAccessedAt: Date.now() - 120_000, pipeline: { state: 'working', landedCount: 0, requiredCount: 2, agentLive: true } }),
  registryRow('ws-tax', 'ABC-118', 'Round tax per line item', { lastAccessedAt: Date.now() - 86_400_000, pipeline: { state: 'in-review', pr: { checks: 'pending', reviewState: 'review-requested', mergeable: null, merged: false } } }),
];

const detail = { id: 'ws-acme', projectId: 'api', kind: 'issue', name: 'feature-abc-123', path: HOME, issueId: 'ABC-123', layoutConfig: null, title: 'Apple Pay at checkout', isFavorite: false };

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
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function openPage(browser: Browser, theme: 'light' | 'dark', width: number, membersJson: unknown = members): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const page = await context.newPage();
  await page.addInitScript((t) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.leftColumnWidth', '212'); // leaves the page the room of its design beside the feed
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, theme);
  await openOnIssues(page, ['', '__all-projects__', 'api', 'web', 'ledger'], { workspacesOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: registeredProjects }));
  await page.route(/\/api\/workspace-registry(\?.*)?$/, (route) => route.fulfill({ json: { workspaces: registry } }));
  await page.route(/\/api\/workspace-registry\/ws-[a-z]+$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').pop()!;
    const row = registry.find((entry) => entry.id === id)!;
    return route.fulfill({ json: id === 'ws-acme' ? detail : { ...detail, id, issueId: row.issueId, title: row.title, projectId: row.projectId, branchName: `feature/${row.issueId.toLowerCase()}`, parentBranch: 'main' } });
  });
  await page.route('**/api/issues/ABC-123/members', (route) => route.fulfill({ json: membersJson }));
  await page.route(/\/api\/issues\/ABC-1(18|30)\/members$/, (route) => route.fulfill({ json: { issueId: 'ABC-118', home: 'api', members: [] } }));
  await page.route('**/api/tickets/ABC-123/work', (route) => route.fulfill({ json: ticketWork }));
  await page.route('**/api/issues/ABC-123/costs', (route) => route.fulfill({ json: { issueId: 'ABC-123', totalCost: 18.42, totalTokens: 0, sessions: [], byModel: {}, conversations: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}/workspace/ws-acme`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByTestId('ticket-workspace-page')).toBeVisible({ timeout: 30_000 });
  return page;
}

function shotPath(file: string): string {
  const dir = process.env.PAN6979_SCREENSHOT_DIR;
  return dir ? path.join(dir, file) : test.info().outputPath(file);
}

async function expectMemberStates(page: Page) {
  await expect(page.getByTestId('ticket-repo-checks-api')).toContainText('Checks failing');
  await expect(page.getByTestId('ticket-repo-merge-api')).toContainText('Blocked by checks');
  await expect(page.getByTestId('ticket-repo-review-web')).toContainText('Approved');
  await expect(page.getByTestId('ticket-repo-merge-web')).toContainText('Ready to merge');
  await expect(page.getByTestId('ticket-repo-merge-web')).toContainText('Mergeable');
  await expect(page.getByTestId('ticket-repo-merge-deploy')).toContainText('Merged');
}

test('the page keeps every state and fits beside the default left side and the Activity feed at 1440 px (PAN-7480)', async ({ browser }) => {
  const page = await openPage(browser, 'light', 1440);
  await page.addInitScript(() => localStorage.removeItem('overdeck.ui.leftColumnWidth'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('ticket-workspace-page')).toBeVisible({ timeout: 30_000 });
  await expectMemberStates(page);
  await expect(page.getByTestId('activity-feed')).toBeVisible();
  expect(await page.getByTestId('ticket-workspace-page').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await page.context().close();
});

for (const theme of ['light', 'dark'] as const) {
  test(`ticket workspace page and Workspaces list at 1440 px (${theme})`, async ({ browser }) => {
    const page = await openPage(browser, theme, 1440);
    // The design is drawn without the Activity Feed side panel; close it when it opens by default.
    const closeFeed = page.getByRole('button', { name: 'Close activity feed' });
    if (await closeFeed.isVisible()) await closeFeed.click();
    await expectMemberStates(page);
    // Two columns: the Conversations panel sits beside the repository table, not below it.
    const table = await page.getByTestId('ticket-repo-table').boundingBox();
    const convs = await page.getByTestId('ticket-conversations').boundingBox();
    expect(convs!.x).toBeGreaterThan(table!.x + table!.width);
    await expect(page.getByTestId('ticket-merge-summary')).toHaveText('1 of 3 PRs merged');
    await expect(page.getByTestId('ticket-conversation-@studio-env/20261220-0001')).toContainText('read only here');

    const section = page.getByTestId('sidebar-workspaces');
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toContainText('3 repos · 1 of 3 merged');
    await expect(section.getByTestId('sidebar-ticket-signal-ws-acme')).toHaveText('Checks failing');
    await expect(section.getByTestId('sidebar-ticket-signal-ws-refund')).toHaveText('Agent working');
    await expect(section.getByTestId('sidebar-all-workspaces')).toHaveText('All workspaces · 2 active');

    await page.screenshot({ path: shotPath(`page-1440-${theme}.png`) });
    await section.screenshot({ path: shotPath(`list-1440-${theme}.png`) });
    await page.context().close();
  });

  test(`ticket workspace page and Workspaces list at 390 px (${theme})`, async ({ browser }) => {
    const page = await openPage(browser, theme, 390);
    await expectMemberStates(page);

    const rows = ['api', 'web', 'deploy'].map((key) => page.getByTestId(`ticket-repo-row-${key}`));
    const boxes = await Promise.all(rows.map((row) => row.boundingBox()));
    for (const box of boxes) expect(box).not.toBeNull();
    expect(boxes[1]!.y).toBeGreaterThan(boxes[0]!.y + boxes[0]!.height - 1);
    expect(boxes[2]!.y).toBeGreaterThan(boxes[1]!.y + boxes[1]!.height - 1);
    expect(Math.abs(boxes[0]!.x - boxes[2]!.x)).toBeLessThan(1);
    const overflow = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="ticket-workspace-page"]')!;
      const root = document.scrollingElement!;
      return { rootScroll: root.scrollWidth, rootClient: root.clientWidth, pageScroll: scroller.scrollWidth, pageClient: scroller.clientWidth };
    });
    expect(overflow.rootScroll).toBe(overflow.rootClient);
    expect(overflow.pageScroll).toBe(overflow.pageClient);

    await page.screenshot({ path: shotPath(`page-390-${theme}.png`), fullPage: true });
    await page.evaluate(() => window.dispatchEvent(new Event('overdeck:open-left-column')));
    const section = page.getByTestId('sidebar-workspaces');
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toBeVisible();
    await page.screenshot({ path: shotPath(`list-390-${theme}.png`) });
    await page.context().close();
  });
}

test('one-project mode, the current row, the list page, the gather panel and a single-repo ticket (light, 1440 px)', async ({ browser }) => {
  const page = await openPage(browser, 'light', 1440);
  const closeFeed = page.getByRole('button', { name: 'Close activity feed' });
  if (await closeFeed.isVisible()) await closeFeed.click();

  // The open ticket's row is current; selecting another moves it.
  const section = page.getByTestId('sidebar-workspaces');
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toHaveAttribute('aria-current', 'page');

  // The gather panel with results: nothing preselected, one pick per project.
  await page.getByTestId('ticket-gather-prs').click();
  const gather = page.getByTestId('gather-ticket-work');
  await expect(gather.getByTestId('gather-results')).toBeVisible();
  await expect(gather.getByTestId('gather-pick-api-412')).toBeChecked();
  await expect(gather.getByTestId('gather-pick-api-412')).toBeDisabled();
  await expect(gather.getByTestId('gather-pick-ledger-55')).not.toBeChecked();
  await expect(gather).toContainText('ABC-123-ledger-wip');
  await gather.screenshot({ path: shotPath('gather-1440-light.png') });

  // A single-repo ticket (no membership record) shows its home row, not an empty page.
  // PAN-7144: an ordinary ticket is not in the Workspaces section; its issue page opens its ticket page.
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-tax')).toHaveCount(0);
  // The issue drawer waits for the first snapshot, so this page load gets the isolated dashboard's own socket.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => { ws.connectToServer(); });
  await page.goto(`${dashboard.baseUrl}/pipeline?issue=ABC-118`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('issue-gather-prs').click();
  await expect(page).toHaveURL(/\/workspace\/ticket%3AABC-118$/);
  await expect(page.getByTestId('gather-ticket-work')).toBeVisible();
  await expect(page.getByTestId('ticket-repo-row-api')).toContainText('feature/abc-118 → main');
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).not.toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: shotPath('single-repo-1440-light.png') });

  // The All workspaces page.
  await section.getByTestId('sidebar-all-workspaces').click();
  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(page.getByTestId('ticket-workspaces-tab-active')).toHaveText('Active · 2');
  await expect(page.getByTestId('ticket-workspaces-row-ws-acme')).toContainText('Checks failing');
  await page.screenshot({ path: shotPath('all-workspaces-1440-light.png') });

  // One-project mode: only the tickets that include ledger, under its caption.
  await page.goto(`${dashboard.baseUrl}/command-deck/ledger`, { waitUntil: 'domcontentloaded' });
  await expect(section.getByTestId('sidebar-workspaces-caption')).toHaveText('Workspaces that include ledger');
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-refund')).toBeVisible();
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-acme')).toHaveCount(0);
  await page.getByTestId('left-column').screenshot({ path: shotPath('one-project-1440-light.png') });
  await page.context().close();
});

test('the All workspaces page at 390 px (dark)', async ({ browser }) => {
  const page = await openPage(browser, 'dark', 390);
  await page.goto(`${dashboard.baseUrl}/workspaces`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('ticket-workspaces-card-ws-acme')).toContainText('1 of 3');
  const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
  expect(overflow).toBe(0);
  await page.screenshot({ path: shotPath('all-workspaces-390-dark.png') });
  await page.context().close();
});

test('a gathered ticket whose tracker runs its own workflow shows its status beside the merged PRs (dark, 1440 px)', async ({ browser }) => {
  const merged = { ...members, landedCount: 3, trackerOwnsStatus: true, members: members.members.map((row) => ({ ...row, blockers: [], merge: 'merged', pr: { ...row.pr, state: 'merged', checks: 'passing' } })) };
  const page = await openPage(browser, 'dark', 1440, merged);
  const closeFeed = page.getByRole('button', { name: 'Close activity feed' });
  if (await closeFeed.isVisible()) await closeFeed.click();
  await expect(page.getByTestId('ticket-merge-summary')).toHaveText('All 3 PRs merged.');
  await expect(page.getByTestId('ticket-tracker-status')).toContainText('status:');
  await expect(page.getByTestId('ticket-merge-footnote')).toContainText('Overdeck does not close ABC-123');
  await page.getByTestId('ticket-merge-status').screenshot({ path: shotPath('tracker-owns-status-1440-dark.png') });
  await page.context().close();
});

test('the palette opens the gather panel for a ticket with no workspace yet (PAN-7144)', async ({ browser }) => {
  const page = await openPage(browser, 'light', 1440);
  await page.route('**/api/issues/ABC-999/members', (route) => route.fulfill({ json: { issueId: 'ABC-999', home: 'api', members: [] } }));
  await page.route('**/api/tickets/ABC-999/work', (route) => route.fulfill({ json: { ...ticketWork, key: 'ABC-999' } }));
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('Search commands, issues, conversations, memory…').fill('gather abc-999');
  await page.getByText('Gather PRs from other projects for ABC-999').click();
  await expect(page).toHaveURL(/\/workspace\/ticket%3AABC-999$/);
  await expect(page.getByTestId('gather-ticket-work').getByTestId('gather-pick-ledger-55')).toBeVisible();
  await page.context().close();
});
