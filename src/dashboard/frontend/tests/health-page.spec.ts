import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const GIB = 1024 ** 3;

let dashboard: IsolatedDashboard;

function systemHealthFixture() {
  return {
    version: 2,
    state: 'healthy',
    updatedAt: '2026-07-17T04:00:00.000Z',
    nextPollMs: 15_000,
    host: {
      state: 'healthy',
      platform: 'linux',
      reasons: [],
      metrics: {
        cpuPercent: 12.5,
        loadAverage1m: 1.2,
        loadPerCore1m: 0.15,
        totalMemoryBytes: 64 * GIB,
        usedMemoryBytes: 24 * GIB,
        availableMemoryBytes: 40 * GIB,
        memoryUsedPercent: 37.5,
        memoryPressureSomeAvg10: 0,
        memoryPressureFullAvg10: 0,
        memoryPressureFreePercent: null,
        swapTotalBytes: 8 * GIB,
        swapUsedBytes: 4 * GIB,
        swapUsedPercent: 50,
        swapActivityBytesPerMinute: 0,
        committedMemoryBytes: 80 * GIB,
        commitLimitBytes: 64 * GIB,
        virtualCommitmentPercent: 125,
      },
    },
    admission: {
      state: 'open',
      availableMemoryBytes: 40 * GIB,
      admittedWorkAgentCount: 0,
      reasons: [],
    },
    agents: [],
    services: [],
    topConsumers: [],
    summary: {
      cpuPercent: 12.5,
      loadAverage1m: 1.2,
      loadPerCore1m: 0.15,
      totalMemoryBytes: 64 * GIB,
      usedMemoryBytes: 24 * GIB,
      availableMemoryBytes: 40 * GIB,
      memoryUsedPercent: 37.5,
      swapTotalBytes: 8 * GIB,
      swapUsedBytes: 4 * GIB,
      swapUsedPercent: 50,
      committedMemoryBytes: 80 * GIB,
      commitLimitBytes: 64 * GIB,
      overcommitPercent: 125,
      agentCount: 0,
      workAgentCount: 0,
      planningAgentCount: 0,
      specialistSessionCount: 0,
      leakedSpecialistCount: 0,
      containerCount: 0,
      containerMemoryBytes: 0,
      overdeckMemoryBytes: 3 * GIB,
      overdeckMemoryPercent: 4.7,
      smeeRelay: {
        configured: false,
        running: false,
        status: 'not_configured',
        message: 'Not configured',
      },
    },
  };
}

async function mockHealthPage(page: Page, agents: unknown[] = []): Promise<void> {
  // Every route without a stub here reaches the isolated dashboard, so each card gets an answer
  // with the fields that the server sends (PAN-8531).
  await pollStatusRoutes(page);
  await page.route('**/api/deploy/staleness', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
  });
  await page.route('**/api/system/health', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...systemHealthFixture(), agents }),
    });
  });
  await page.route('**/api/health/agents', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(agents) });
  });
  await page.route('**/api/specialists/projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  for (const path of [
    'conversations',
    'registered-projects',
    'conversations/pending-input',
    'git-activity',
  ]) {
    await page.route(`**/api/${path}`, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });
  }
  await page.route('**/api/session-trees**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"trees":[]}' });
  });
  await page.route('**/api/settings', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{}',
    });
  });
  await page.route('**/api/tracker-status', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"configured":[]}' });
  });
  await page.route('**/api/version', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"version":"test"}' });
  });
}

test.describe('PAN-2647 Health page', () => {
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    dashboard = await startIsolatedDashboard({ env: { HOST: '127.0.0.1' } });
  });

  test.afterAll(async () => {
    await dashboard?.stop();
  });

  test('keeps host and Deacon visible with zero agents', async ({ page }) => {
    await mockHealthPage(page);
    await page.goto(`${dashboard.baseUrl}/health`);

    await expect(page.getByRole('heading', { name: 'Host health' })).toBeVisible();
    await expect(page.getByRole('main').getByText('Deacon', { exact: true })).toBeVisible();
    await expect(page.getByText('No agents to monitor')).toBeVisible();
    await expect(page.getByLabel('Wedged agents: 0')).toBeVisible();
  });

  test('renders a wedged agent by an accessible status name', async ({ page }) => {
    const agents = [{
      id: 'agent-wedged',
      status: 'wedged',
      reasons: [{
        code: 'agent.wedged',
        domain: 'agent',
        severity: 'critical',
        message: 'No progress since the last accepted activity.',
      }],
      lifecycle: 'active',
    }];
    await mockHealthPage(page, agents);
    await page.goto(`${dashboard.baseUrl}/health`);

    await expect(page.getByLabel('Wedged agents: 1')).toBeVisible();
    await expect(page.getByLabel('agent-wedged status: Wedged')).toBeVisible();
    await expect(page.getByText('No progress since the last accepted activity.')).toBeVisible();
  });

  test('degrades a failed system-health route to unavailable without a client exception', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
    await mockHealthPage(page);
    await page.route('**/api/system/health', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'text/plain',
        body: 'fixture unavailable',
      });
    });
    await page.goto(`${dashboard.baseUrl}/health`);

    await expect(page.getByRole('button', { name: 'Health unavailable · Retry' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Host health' })).toBeVisible();
    await expect(page.getByText('CPU unavailable')).toBeVisible();
    await expect(page.getByText('Memory unavailable')).toBeVisible();
    await expect(page.getByText('The dashboard hit an error.')).toHaveCount(0);
    expect(pageErrors, `Unexpected browser exceptions:\n${pageErrors.join('\n\n')}`).toEqual([]);
  });
});
