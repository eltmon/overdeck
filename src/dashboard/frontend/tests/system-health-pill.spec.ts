import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const GIB = 1024 ** 3;

let dashboard: IsolatedDashboard;

function systemHealthFixture(state: 'measuring' | 'healthy' | 'unavailable' = 'healthy') {
  const unavailable = state === 'unavailable';
  const measuring = state === 'measuring';
  const metrics = {
    cpuPercent: unavailable || measuring ? null : 12.5,
    loadAverage1m: unavailable || measuring ? null : 1.2,
    loadPerCore1m: unavailable || measuring ? null : 0.15,
    totalMemoryBytes: unavailable || measuring ? null : 64 * GIB,
    usedMemoryBytes: unavailable || measuring ? null : 24 * GIB,
    availableMemoryBytes: unavailable || measuring ? null : 40 * GIB,
    memoryUsedPercent: unavailable || measuring ? null : 37.5,
    memoryPressureSomeAvg10: unavailable || measuring ? null : 0,
    memoryPressureFullAvg10: unavailable || measuring ? null : 0,
    memoryPressureFreePercent: null,
    swapTotalBytes: unavailable || measuring ? null : 8 * GIB,
    swapUsedBytes: unavailable || measuring ? null : 4 * GIB,
    swapUsedPercent: unavailable || measuring ? null : 50,
    swapActivityBytesPerMinute: unavailable || measuring ? null : 0,
    committedMemoryBytes: unavailable || measuring ? null : 80 * GIB,
    commitLimitBytes: unavailable || measuring ? null : 64 * GIB,
    virtualCommitmentPercent: unavailable || measuring ? null : 125,
  };
  const unavailableReason = unavailable ? [{
    code: 'system.health_snapshot.unavailable',
    domain: 'host',
    severity: 'critical',
    message: 'The system health snapshot is unavailable.',
  }] : [];

  return {
    version: 2,
    state,
    updatedAt: '2026-07-17T04:00:00.000Z',
    nextPollMs: measuring ? 1_000 : 15_000,
    host: {
      state,
      platform: unavailable ? 'unsupported' : 'linux',
      reasons: unavailableReason,
      metrics,
    },
    admission: {
      state: unavailable || measuring ? 'unavailable' : 'open',
      availableMemoryBytes: unavailable || measuring ? null : 40 * GIB,
      admittedWorkAgentCount: 2,
      reasons: [],
    },
    agents: [],
    services: [{
      id: 'smee-relay',
      label: 'Webhook relay',
      required: false,
      status: 'not_configured',
      message: 'Not configured',
      reasons: [],
    }],
    topConsumers: [],
    summary: {
      cpuPercent: unavailable || measuring ? 0 : 12.5,
      loadAverage1m: unavailable || measuring ? 0 : 1.2,
      loadPerCore1m: unavailable || measuring ? 0 : 0.15,
      totalMemoryBytes: unavailable || measuring ? 0 : 64 * GIB,
      usedMemoryBytes: unavailable || measuring ? 0 : 24 * GIB,
      availableMemoryBytes: unavailable || measuring ? 0 : 40 * GIB,
      memoryUsedPercent: unavailable || measuring ? 0 : 37.5,
      swapTotalBytes: unavailable || measuring ? 0 : 8 * GIB,
      swapUsedBytes: unavailable || measuring ? 0 : 4 * GIB,
      swapUsedPercent: unavailable || measuring ? 0 : 50,
      committedMemoryBytes: unavailable || measuring ? 0 : 80 * GIB,
      commitLimitBytes: unavailable || measuring ? 0 : 64 * GIB,
      overcommitPercent: unavailable || measuring ? 0 : 125,
      agentCount: 0,
      workAgentCount: 0,
      planningAgentCount: 0,
      specialistSessionCount: 0,
      leakedSpecialistCount: 0,
      containerCount: 0,
      containerMemoryBytes: 0,
      overdeckMemoryBytes: 3 * GIB,
      overdeckMemoryPercent: unavailable || measuring ? 0 : 4.7,
      smeeRelay: {
        configured: false,
        running: false,
        status: 'not_configured',
        message: 'Not configured',
      },
    },
  };
}

async function mockAppShell(page: Page): Promise<void> {
  // Every route without a stub here reaches the isolated dashboard, so each card gets an answer
  // with the fields that the server sends (PAN-8531).
  await pollStatusRoutes(page);
  await page.route('**/api/deploy/staleness', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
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

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((selectedTheme) => {
    localStorage.setItem('overdeck.ui.theme', selectedTheme);
  }, theme);
  await page.reload();
}

async function assertNoClientException(page: Page, errors: string[]): Promise<void> {
  await expect(page.getByText('The dashboard hit an error.')).toHaveCount(0);
  expect(errors, `Unexpected browser exceptions:\n${errors.join('\n\n')}`).toEqual([]);
}

test.describe('PAN-2647 system health pill', () => {
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    expect(process.versions.node.split('.')[0]).toBe('22');
    dashboard = await startIsolatedDashboard({ env: { HOST: '127.0.0.1' } });
  });

  test.afterAll(async () => {
    await dashboard?.stop();
  });

  test('boots the built Node 22 dashboard and serves every retained health projection', async () => {
    for (const path of [
      '/api/system/health',
      '/api/godview/system-health',
      '/api/deploy/staleness',
      '/api/health/agents',
      '/api/resources',
    ]) {
      const response = await fetch(`${dashboard.baseUrl}${path}`);
      expect(response.ok, `${path} returned ${response.status}`).toBe(true);
      await response.json();
    }

    const logs = dashboard.output();
    expect(logs).toContain('Dashboard listening on http://127.0.0.1:');
    expect(logs).not.toMatch(
      /ERR_REQUIRE_CYCLE_MODULE|Cannot require\(\) ES Module.*cycle|FiberFailure|Effect layer.*(?:failed|failure)|Service not found/i,
    );
  });

  test('moves from first-run measuring to healthy without treating historical swap as pressure', async ({ page }, info) => {
    const browserErrors: string[] = [];
    page.on('pageerror', (error) => browserErrors.push(error.stack ?? error.message));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      // pollStatusRoutes answers /api/page-status with 404 on purpose.
      const url = message.location().url;
      if (url && new URL(url).pathname === '/api/page-status') return;
      browserErrors.push(message.text());
    });
    await mockAppShell(page);
    await page.addInitScript(() => {
      if (localStorage.getItem('overdeck.ui.theme') === null) {
        localStorage.setItem('overdeck.ui.theme', 'light');
      }
    });
    let requestCount = 0;
    await page.route('**/api/system/health', async (route) => {
      const state = requestCount++ === 0 ? 'measuring' : 'healthy';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(systemHealthFixture(state)),
      });
    });

    await page.goto(`${dashboard.baseUrl}/health`);
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await expect(page.getByRole('button', { name: 'Measuring system health…' })).toBeVisible();
    const healthyPill = page.getByRole('button', { name: 'Healthy · 40 GB available' });
    await expect(healthyPill).toBeVisible({ timeout: 5_000 });
    await healthyPill.click();

    const dialog = page.getByRole('dialog', { name: 'System health' });
    await expect(dialog.getByText('50.0%')).toBeVisible();
    await expect(dialog.getByText('Overcommit 125.0%')).toBeVisible();
    await expect(dialog.getByText(/Critical/)).toHaveCount(0);
    await expect(dialog.getByText(/Warning/)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('system-health-light.png'), fullPage: true });

    await page.getByRole('button', { name: 'Close system health' }).click();
    await setTheme(page, 'dark');
    await expect(page.locator('html')).toHaveClass(/dark/);
    await healthyPill.click();
    await expect(page.getByRole('dialog', { name: 'System health' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('system-health-dark.png'), fullPage: true });
    await assertNoClientException(page, browserErrors);
  });

  test('retains specialist, agent, and container cleanup actions with reversible leaked focus', async ({ page }) => {
    const requests: string[] = [];
    const fixture = systemHealthFixture('healthy');
    const actionFixture = {
      ...fixture,
      topConsumers: [
        {
          id: 'specialist-review-agent',
          label: 'specialist-review-agent',
          type: 'specialist',
          memoryBytes: 3 * GIB,
          memoryGb: 3,
          currentIssue: 'PAN-2647',
          leaked: true,
          killTarget: {
            kind: 'specialist',
            projectKey: 'overdeck',
            issueId: 'PAN-2647',
            specialistType: 'review-agent',
          },
        },
        {
          id: 'agent-pan-2647',
          label: 'agent-pan-2647',
          type: 'agent',
          memoryBytes: GIB,
          memoryGb: 1,
          issueId: 'PAN-2647',
          killTarget: { kind: 'agent', agentId: 'agent-pan-2647' },
        },
        {
          id: 'abcdef123456',
          label: 'overdeck-feature-pan-2647-api-1',
          type: 'container',
          memoryBytes: 2 * GIB,
          memoryGb: 2,
          killTarget: { kind: 'container', containerId: 'abcdef123456' },
        },
      ],
      summary: {
        ...fixture.summary,
        agentCount: 1,
        workAgentCount: 1,
        specialistSessionCount: 1,
        leakedSpecialistCount: 1,
        containerCount: 1,
        containerMemoryBytes: 2 * GIB,
      },
    };

    await mockAppShell(page);
    await page.route('**/api/system/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(actionFixture),
      });
    });
    for (const pattern of [
      '**/api/specialists/overdeck/PAN-2647/review-agent/kill',
      '**/api/agents/agent-pan-2647',
      '**/api/resources/docker/container/abcdef123456',
    ]) {
      await page.route(pattern, async (route) => {
        requests.push(route.request().url());
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"success":true,"ok":true}',
        });
      });
    }

    await page.goto(`${dashboard.baseUrl}/health`);
    await page.getByRole('button', { name: 'Healthy · 40 GB available' }).click();

    await page.getByTitle('Kill specialist specialist-review-agent').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Kill' }).click();
    await expect.poll(() => requests.length).toBe(1);
    await page.getByRole('button', { name: 'Show all' }).click();

    await page.getByTitle('Kill agent-pan-2647').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Kill' }).click();
    await expect.poll(() => requests.length).toBe(2);

    await page.getByTitle('Remove container overdeck-feature-pan-2647-api-1').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect.poll(() => requests.length).toBe(3);

    expect(requests.some((url) => url.includes('/api/specialists/overdeck/PAN-2647/review-agent/kill'))).toBe(true);
    expect(requests.some((url) => url.includes('/api/agents/agent-pan-2647'))).toBe(true);
    expect(requests.some((url) => url.includes('/api/resources/docker/container/abcdef123456'))).toBe(true);
  });

  test('keeps the popover inside a 320px viewport and dismissible', async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await mockAppShell(page);
    await page.route('**/api/system/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(systemHealthFixture('healthy')),
      });
    });

    await page.goto(`${dashboard.baseUrl}/health`);
    const trigger = page.getByRole('button', { name: 'Healthy · 40 GB available' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'System health' });
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    await page.screenshot({ path: info.outputPath('system-health-narrow-320.png'), fullPage: true });

    await page.getByRole('button', { name: 'Close system health' }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});
