import { expect, test, type Page } from '@playwright/test';
import { isGet, nextResponse } from './fixtures/next-response.js';

const DASHBOARD_URL = process.env['DASHBOARD_URL'] ?? 'http://localhost:3010';

interface ResourceIssue {
  issueId: string;
  title: string;
  projectName: string;
  branch: string;
  status: string;
  stateLabel: string;
  agentStatus: string | null;
  hasPlanning: boolean;
  hasPrd: boolean;
  hasState: boolean;
  isShadow: boolean;
  rawTrackerState?: string;
  resourceSources: string[];
  resourceDetails: {
    hasWorkspace: boolean;
    localBranchCount: number;
    remoteBranchCount: number;
    tmuxSessionCount: number;
    prs: Array<{
      number: number;
      title: string;
      state: string;
      isDraft: boolean;
    }>;
    hasXbrief: boolean;
    hasTasks: boolean;
    dockerContainerCount: number;
  };
}

interface ResourceDetailIdentifiers {
  workspacePaths: string[];
  localBranchNames: string[];
  remoteBranchNames: string[];
  tmuxSessionNames: string[];
  prs: Array<{
    number: number;
    title: string;
    state: string;
    isDraft: boolean;
  }>;
  dockerContainerNames: string[];
}

const RESOURCE_ISSUES: ResourceIssue[] = [
  {
    issueId: 'PAN-862',
    title: 'Resource strip visual test',
    projectName: 'overdeck',
    branch: 'feature/pan-862',
    status: 'running',
    stateLabel: 'In Progress',
    agentStatus: 'active',
    hasPlanning: true,
    hasPrd: true,
    hasState: true,
    isShadow: false,
    resourceSources: ['workspace', 'branch', 'tmux', 'vbrief', 'tasks', 'pr', 'docker'],
    resourceDetails: {
      hasWorkspace: true,
      localBranchCount: 1,
      remoteBranchCount: 1,
      tmuxSessionCount: 2,
      prs: [
        {
          number: 862,
          title: 'PAN-862 main PR',
          state: 'OPEN',
          isDraft: false,
        },
        {
          number: 863,
          title: 'PAN-862 draft PR',
          state: 'OPEN',
          isDraft: true,
        },
      ],
      hasXbrief: true,
      hasTasks: true,
      dockerContainerCount: 1,
    },
  },
  {
    issueId: 'PAN-777',
    title: 'Closed but still allocated',
    projectName: 'overdeck',
    branch: 'feature/pan-777',
    status: 'idle',
    stateLabel: 'Closed',
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: false,
    isShadow: false,
    rawTrackerState: 'closed',
    resourceSources: ['workspace', 'branch'],
    resourceDetails: {
      hasWorkspace: true,
      localBranchCount: 1,
      remoteBranchCount: 0,
      tmuxSessionCount: 0,
      prs: [],
      hasXbrief: false,
      hasTasks: false,
      dockerContainerCount: 0,
    },
  },
];

const RESOURCE_DETAIL_IDENTIFIERS: Record<string, ResourceDetailIdentifiers> = {
  'PAN-862': {
    workspacePaths: ['/tmp/workspaces/feature-pan-862'],
    localBranchNames: ['feature/pan-862'],
    remoteBranchNames: ['origin/feature/pan-862'],
    tmuxSessionNames: ['agent-pan-862', 'review-pan-862'],
    prs: [
      {
        number: 862,
        title: 'PAN-862 main PR',
        state: 'OPEN',
        isDraft: false,
      },
      {
        number: 863,
        title: 'PAN-862 draft PR',
        state: 'OPEN',
        isDraft: true,
      },
    ],
    dockerContainerNames: ['pan-862-db'],
  },
  'PAN-777': {
    workspacePaths: ['/tmp/workspaces/feature-pan-777'],
    localBranchNames: ['feature/pan-777'],
    remoteBranchNames: [],
    tmuxSessionNames: [],
    prs: [],
    dockerContainerNames: [],
  },
};

async function selectSidebarProject(page: Page, projectName: string) {
  // PAN-5293: projects are picked from the left column's project switcher.
  const switcher = page.getByTestId('project-switcher');
  await expect(switcher).toBeVisible({ timeout: 20_000 });

  // The dashboard recovery overlay is fixed and full-screen. In CI it can
  // briefly outlive app boot and keep Playwright waiting for an actionable
  // pointer click even though the switcher has rendered.
  await page.locator('#pan-recovery-overlay').evaluate((el) => el.remove()).catch(() => {});
  await switcher.dispatchEvent('click');
  const row = page.getByTestId(`project-switcher-row-${projectName}`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.dispatchEvent('click');
}

test.describe('Command Deck resource strip', () => {
  test('renders concrete resource icons and hover details for resource-allocated issues', async ({ page }) => {
    await page.route('**/api/issues/resource-allocated*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(RESOURCE_ISSUES),
      });
    });
    await page.route('**/api/registered-projects', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ key: 'overdeck', name: 'overdeck', path: '/tmp/overdeck' }]),
      });
    });
    await page.route('**/api/pipeline/membership**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    });
    await page.route('**/api/issues/*/resource-details', async (route) => {
      const url = new URL(route.request().url());
      const issueId = url.pathname.split('/').at(-2)?.toUpperCase();
      const payload = issueId ? RESOURCE_DETAIL_IDENTIFIERS[issueId] : null;
      await route.fulfill({
        status: payload ? 200 : 404,
        contentType: 'application/json',
        body: JSON.stringify(payload ?? { error: 'Not found' }),
      });
    });
    await page.route('**/api/session-trees**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ trees: [] }),
      });
    });
    await page.route('**/api/conversations**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    });
    await page.route('**/api/costs/by-issue**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ issues: [] }),
      });
    });
    await page.route('**/api/version**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ version: 'test' }),
      });
    });
    // PAN-1696: the merge-train surfaces read the aggregate namespace now.
    await page.route('**/api/merge-train/generations?view=members', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    });
    await page.route('**/api/merge-train/queues', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    });
    await page.route('**/api/boot-reconciliation', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          decision: null,
          perAgent: {},
          decidedAt: null,
          bootId: null,
          graceDeadline: null,
          set: [],
        }),
      });
    });

    await page.goto(`${DASHBOARD_URL}/command-deck`);
    // PAN-5293 F-D16: a row's badges and resource strip sit in its expanded
    // body, so open both rows before the deck renders them.
    await page.evaluate(() => {
      localStorage.setItem('mc-feature-expanded:PAN-862', 'true');
      localStorage.setItem('mc-feature-expanded:PAN-777', 'true');
    });
    await page.reload();

    // Select the project from the left column's project switcher. This sets selectedProject, which
    // mounts the ProjectNode (already expanded) in the Issues section.
    // PAN-1609: wait for the sidebar entry to mount before clicking — under CI
    // load the initial app boot (WS connect + first snapshot) can take several
    // seconds, and a click that races the mount silently no-ops, leaving the
    // rows un-rendered and flaking the first toBeVisible below.
    await selectSidebarProject(page, 'overdeck');
    await page.getByTestId('left-list-tab-issues').click();

    const pan862Item = page.locator('[data-component="feature-item"][data-issue-id="PAN-862"]');
    const pan777Item = page.locator('[data-component="feature-item"][data-issue-id="PAN-777"]');
    const pan862Row = pan862Item.locator('[class*="featureItemRow"]').first();
    const pan777Row = pan777Item.locator('[class*="featureItemRow"]').first();
    // First assertion after project selection gates on the data load + render —
    // give it generous headroom (the remaining assertions render together once
    // the row is present and keep the default timeout).
    await expect(pan862Row).toBeVisible({ timeout: 20_000 });
    await expect(pan777Row).toBeVisible();
    await expect(pan777Item.locator('[class*="featureStateBadge"]').getByText('Closed', { exact: true })).toBeVisible();

    // PAN-4201: resource chips are icon-only — the fact lives in title/aria-label,
    // not visible text. No workspace/branch/tmux/xBRIEF/tasks/docker chip shows
    // a visible label; only the PR chip carries a compact `#<number>` badge.
    const expectResourceChip = async (title: string) => {
      const chip = pan862Item.getByTitle(title);
      await expect(chip).toBeVisible();
      await expect(chip.locator('svg')).toBeVisible();
      return chip;
    };

    const workspaceIcon = await expectResourceChip('workspace: allocated');
    await expectResourceChip('branch: local 1 · remote 1');
    await expectResourceChip('tmux: 2 sessions');
    await expectResourceChip('xBRIEF: present');
    await expectResourceChip('tasks: present');
    const prChip = await expectResourceChip('PR: #862 (open) · #863 (open, draft)');
    await expect(prChip.getByText('#862', { exact: true })).toBeVisible();
    // PAN-4201 WI-7: PAN-862 is expanded by default (stateLabel 'In Progress')
    // and has a docker container, so the expanded Containers group renders it
    // and the cluster omits its own docker icon — each fact appears once.
    await expect(pan862Item.getByTitle('docker: 1 container')).toHaveCount(0);
    await expect(pan862Item.getByText('Containers', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('1 container', { exact: true })).toBeVisible();
    // The popover reads its details once, on the first hover or focus, so listen before the next click (PAN-7031).
    const popoverDetails = nextResponse(page, isGet('/api/issues/PAN-862/resource-details'));
    await pan862Item.getByRole('button', { name: 'Expand resources' }).click();
    await expect(pan862Item.getByTitle('pan-862-db')).toBeVisible();
    await expect(pan862Item.getByText('workspace', { exact: true })).toHaveCount(0);
    await expect(pan862Item.getByText('branch local 1 · remote 1', { exact: true })).toHaveCount(0);
    await workspaceIcon.hover();
    await popoverDetails;

    await expect(pan862Item.getByText('workspace: /tmp/workspaces/feature-pan-862', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('branch (local): feature/pan-862', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('branch (remote): origin/feature/pan-862', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('tmux: agent-pan-862', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('tmux: review-pan-862', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('xBRIEF present', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('tasks present', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('PR: #862 PAN-862 main PR (open)', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('PR: #863 PAN-862 draft PR (open, draft)', { exact: true })).toBeVisible();
    await expect(pan862Item.getByText('docker: pan-862-db', { exact: true })).toBeVisible();

    // Close PAN-862's popover before touching PAN-777 — it renders upward
    // (`bottom: calc(100% + 4px)`) and the now-expanded Containers group
    // pushed the row taller, so an open popover can overlap the next row.
    await page.mouse.move(0, 0);
    await expect(pan862Item.locator('[class*="featureResourcePopover"]')).toHaveCount(0);

    const closedWorkspaceIcon = pan777Item.getByTitle('workspace: allocated');
    await expect(closedWorkspaceIcon.locator('svg')).toBeVisible();
    await closedWorkspaceIcon.hover();
    await expect(pan777Item.getByRole('button', { name: 'Cleanup' }).first()).toBeVisible();
  });
});
