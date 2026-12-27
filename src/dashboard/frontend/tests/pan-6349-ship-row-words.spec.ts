// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-6349 — the project-tree ship-lane row wording distinguishes a mergeable
 * PR, a merged-but-open issue, and a closed one, instead of calling all three
 * "Ready to merge". PAN-7616 changed the first to "Approved, waits for the merge".
 *
 * Page setup follows pan-4201-issue-tree.spec.ts: DASHBOARD_URL (default
 * http://localhost:3450), the same /api/issues/resource-allocated and
 * supporting route mocks, navigation to /command-deck, a 1440x900 viewport,
 * light theme.
 *
 * The stage word reads **store** state (derivedIssueStateByIssueId and
 * issuesRaw), which the REST mocks above do not fill. Seeded with the
 * pan-4661-mobile-pipeline.spec.ts technique instead: an `addInitScript`
 * writes the `pan-snapshot-cache-v1` localStorage entry (EventRouter's
 * instant-render path calls `syncSnapshot` on it before any WebSocket
 * bootstrap), and `/ws/rpc` is closed so the live bootstrap can never
 * overwrite the seeded cast with a real, empty one.
 *
 * PAN-99601/99602/99603 cannot exist live: a real ready row gets merged and a
 * real merged row gets closed out, so no live boot guarantees "one of each".
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';

const DASHBOARD_URL = process.env['DASHBOARD_URL'] ?? 'http://localhost:3450';

// Resolved from repo root, not cwd — `npx playwright test` is documented to run
// from `src/dashboard/frontend`, and a cwd-relative path would write a stray
// `src/dashboard/frontend/docs/` tree instead of the real docs/screenshots/.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCREENSHOTS_DIR = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-6349');

interface MockIssue {
  issueId: string;
  title: string;
  projectName: string;
  branch: string;
  status: string;
  stateLabel: string;
  state: string | null;
  agentStatus: string | null;
  hasPlanning: boolean;
  hasPrd: boolean;
  hasState: boolean;
  isShadow: boolean;
  resourceSources: string[];
  resourceDetails: {
    hasWorkspace: boolean;
    localBranchCount: number;
    remoteBranchCount: number;
    tmuxSessionCount: number;
    prs: Array<{ number: number; title: string; state: string; isDraft: boolean }>;
    hasXbrief: boolean;
    hasTasks: boolean;
    hasPrd: boolean;
    dockerContainerCount: number;
  };
}

const BASE_RESOURCE_DETAILS = {
  hasWorkspace: true,
  localBranchCount: 1,
  remoteBranchCount: 0,
  tmuxSessionCount: 0,
  prs: [],
  hasXbrief: false,
  hasTasks: false,
  hasPrd: false,
  dockerContainerCount: 0,
};

function makeMockIssue(overrides: Partial<MockIssue> & Pick<MockIssue, 'issueId' | 'title'>): MockIssue {
  return {
    issueId: overrides.issueId,
    title: overrides.title,
    projectName: 'overdeck',
    branch: `feature/${overrides.issueId.toLowerCase()}`,
    status: 'idle',
    stateLabel: 'Allocated',
    state: null,
    agentStatus: null,
    hasPlanning: true,
    hasPrd: false,
    hasState: true,
    isShadow: false,
    resourceSources: ['workspace', 'branch'],
    resourceDetails: { ...BASE_RESOURCE_DETAILS },
    ...overrides,
  };
}

const MOCK_ISSUES: MockIssue[] = [
  makeMockIssue({ issueId: 'PAN-99601', title: 'Approved and mergeable', state: 'ready' }),
  makeMockIssue({ issueId: 'PAN-99602', title: 'Merged, still open', state: 'merged' }),
  makeMockIssue({ issueId: 'PAN-99603', title: 'Merged via non-PR landing', state: 'working' }),
];

function buildSnapshot(): DashboardSnapshot {
  const issues = [
    { id: 'PAN-99601', identifier: 'PAN-99601', title: 'Approved and mergeable', labels: [], priority: 2, state: 'open', status: 'open', url: 'https://example.com/PAN-99601', createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' },
    { id: 'PAN-99602', identifier: 'PAN-99602', title: 'Merged, still open', labels: [], priority: 2, state: 'open', status: 'open', url: 'https://example.com/PAN-99602', createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' },
    {
      id: 'PAN-99603',
      identifier: 'PAN-99603',
      title: 'Merged via non-PR landing',
      labels: [],
      priority: 2,
      state: 'open',
      status: 'open',
      url: 'https://example.com/PAN-99603',
      createdAt: '2026-12-09T00:00:00Z',
      updatedAt: '2026-12-09T00:00:00Z',
      pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null },
    },
  ];
  const derivedIssueStates = [
    {
      issueId: 'PAN-99601',
      state: 'ready',
      pr: { url: 'https://example.com/pr/99601', number: 99601, reviewState: 'approved', checks: 'green', mergeable: true },
    },
    { issueId: 'PAN-99602', state: 'merged' },
    { issueId: 'PAN-99603', state: 'working' },
  ];
  return {
    sequence: 1,
    timestamp: '2026-12-09T00:00:00Z',
    specialists: [],
    backendPanes: [],
    agents: [],
    issues,
    derivedIssueStates,
  } as unknown as DashboardSnapshot;
}

async function mockApi(page: Page) {
  await page.route('**/api/issues/resource-allocated*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_ISSUES) });
  });
  await page.route('**/api/registered-projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ key: 'overdeck', name: 'overdeck', path: '/tmp/overdeck' }]) });
  });
  await page.route('**/api/pipeline/membership**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  await page.route('**/api/issues/*/resource-details', async (route) => {
    const url = new URL(route.request().url());
    const issueId = url.pathname.split('/').at(-2)?.toUpperCase();
    const issue = MOCK_ISSUES.find((i) => i.issueId === issueId);
    const payload = issue
      ? {
          workspacePaths: [`/tmp/workspaces/feature-${issue.issueId.toLowerCase()}`],
          localBranchNames: [issue.branch],
          remoteBranchNames: [],
          tmuxSessionNames: [],
          prs: [],
          dockerContainerNames: [],
        }
      : null;
    await route.fulfill({ status: payload ? 200 : 404, contentType: 'application/json', body: JSON.stringify(payload ?? { error: 'Not found' }) });
  });
  await page.route('**/api/session-trees**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ trees: [] }) });
  });
  await page.route('**/api/conversations**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  await page.route('**/api/costs/by-issue**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ issues: [] }) });
  });
  await page.route('**/api/version**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: 'test' }) });
  });
  await page.route('**/api/merge-train/generations?view=members', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  await page.route('**/api/merge-train/queues', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  await page.route('**/api/boot-reconciliation', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ decision: null, perAgent: {}, decidedAt: null, bootId: null, graceDeadline: null, set: [] }),
    });
  });
}

async function installSnapshotSeed(page: Page): Promise<void> {
  const cacheEntry = { data: buildSnapshot(), timestamp: '2026-12-09T00:00:00Z' };
  await page.addInitScript((entry) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
  }, cacheEntry);
  // The live bootstrap must never overwrite the seeded cast with a real,
  // empty one once /ws/rpc is reachable.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function selectSidebarProject(page: Page, projectName: string) {
  const switcher = page.getByTestId('project-switcher');
  await expect(switcher).toBeVisible({ timeout: 20_000 });
  await page.locator('#pan-recovery-overlay').evaluate((el) => el.remove()).catch(() => {});
  await switcher.dispatchEvent('click');
  const row = page.getByTestId(`project-switcher-row-${projectName}`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.dispatchEvent('click');
}

async function gotoIssueTree(page: Page) {
  await mockApi(page);
  await installSnapshotSeed(page);
  await page.goto(`${DASHBOARD_URL}/command-deck`);
  await page.evaluate(() => {
    localStorage.setItem('overdeck.ui.theme', 'light');
  });
  await page.reload();
  await selectSidebarProject(page, 'overdeck');
  await page.getByTestId('left-list-tab-issues').click();
  await page.getByTestId('issues-merged').click();
  await expect(page.locator('[data-component="feature-item"][data-issue-id="PAN-99601"]')).toBeVisible({ timeout: 20_000 });
}

test.describe('PAN-6349 ship row words', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('words each ship row by shipRowStatus and commits the screenshot', async ({ page }) => {
    await gotoIssueTree(page);

    const readyRow = page.locator('[data-component="feature-item"][data-issue-id="PAN-99601"]');
    await expect(readyRow).toContainText('Approved, waits for the merge');

    const mergedRow = page.locator('[data-component="feature-item"][data-issue-id="PAN-99602"]');
    await expect(mergedRow).toContainText('Merged');

    const limboRow = page.locator('[data-component="feature-item"][data-issue-id="PAN-99603"]');
    await expect(limboRow).toContainText('Merged');

    await page.screenshot({ path: `${SCREENSHOTS_DIR}/project-tree.png`, fullPage: true });
  });
});
