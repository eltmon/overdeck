/** Home setup on macOS with Homebrew. The isolated dashboard serves the built frontend. */
import { expect, test } from '@playwright/test';
import type { SetupInstallTargets } from '../src/components/home/useSetupInstalls';
import { startIsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isGet, nextResponse } from './fixtures/next-response.js';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

const dockerCommand = 'Install Docker Desktop — https://docker.com/products/docker-desktop';

function prerequisites(targets: SetupInstallTargets) {
  const herdr = targets.herdr.job.state === 'succeeded';
  const tmux = targets.tmux.job.state === 'succeeded';
  return {
    platform: 'darwin',
    allRequiredFound: herdr,
    backend: { name: 'herdr', available: herdr, reason: herdr ? null : 'Missing Herdr' },
    checks: [
      { id: 'herdr', name: 'Herdr', required: true, found: herdr, install: { mac: 'pan install' } },
      { id: 'tmux', name: 'tmux', required: false, found: tmux, install: { mac: 'brew install tmux' } },
      { id: 'docker', name: 'Docker', required: false, found: false, install: { mac: dockerCommand } },
    ],
  };
}

test('Set up installs Herdr and tmux in place and explains the Docker Desktop step', async ({ page, context }) => {
  const targets: SetupInstallTargets = {
    tools: { block: null, job: { state: 'idle' } },
    herdr: { block: null, job: { state: 'idle' } },
    tmux: { block: null, job: { state: 'idle' } },
    gh: { block: null, job: { state: 'idle' } },
    socat: { block: 'unsupported-platform', job: { state: 'idle' } },
  };
  const posts: string[] = [];

  // Page routes take precedence. If one misses a request, never let it install on the host.
  await context.route((url) => url.pathname.startsWith('/api/prereqs/installs'), async (route) => {
    await route.abort();
    throw new Error(`Unhandled setup request: ${route.request().method()} ${route.request().url()}`);
  });
  await page.route(/\/api\/prereqs\/installs(\/|$)/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === '/api/prereqs/installs') {
      return route.fulfill({ json: { targets } });
    }
    const target = path.split('/').at(-1);
    if (request.method() !== 'POST' || (target !== 'herdr' && target !== 'tmux')) {
      return route.fallback();
    }
    posts.push(path);
    targets[target].job = {
      state: 'running', trigger: 'button', startedAt: new Date().toISOString(), detail: `Downloading ${target}`, missing: null,
    };
    return route.fulfill({ status: 202, json: targets[target] });
  });
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: prerequisites(targets) }));
  await page.addInitScript(() => localStorage.setItem('overdeck:ui-mode', 'simple'));

  const dashboard = await startIsolatedDashboard();
  try {
    const initialStatus = page.waitForResponse(`${dashboard.baseUrl}/api/prereqs/installs`);
    await page.goto(`${dashboard.baseUrl}/`);
    await initialStatus;
    const document = await page.evaluateHandle(() => window.document);
    const card = page.locator('[data-component="get-set-up-card"]');
    await expect(card).toBeVisible({ timeout: 20_000 });
    for (const [target, id, ready] of [
      ['herdr', 'agents', 'Agents can start'],
      ['tmux', 'terminals', 'Plain terminals are ready'],
    ] as const) {
      const row = card.locator(`[data-setup-row="${id}"]`);
      await expect(row.locator('code')).toHaveCount(0);
      await row.getByRole('button', { name: 'Set up' }).click();
      await expect(row.getByLabel('installing')).toBeVisible();
      await expect(row).toContainText('Installing…');
      await expect(row).toContainText(`Downloading ${target}`);
      await expect(row.locator('code')).toHaveCount(0);

      const job = targets[target].job;
      if (job.state !== 'running') throw new Error(`Expected a running ${target} install`);
      const report = nextResponse(page, isGet('/api/prerequisites'), async (response) => {
        const { checks } = await response.json() as { checks: Array<{ id: string; found: boolean }> };
        return checks.some((check) => check.id === target && check.found);
      });
      targets[target].job = {
        state: 'succeeded', trigger: job.trigger, startedAt: job.startedAt, finishedAt: new Date().toISOString(),
      };
      await report;
      await expect(row).toContainText(ready);
      await expect(row.locator('code')).toHaveCount(0);
    }

    const docker = card.locator('[data-setup-row="docker"]');
    await docker.getByRole('button', { name: 'Set up' }).click();
    await expect(docker.locator('code')).toHaveText(dockerCommand);
    await expect(docker).toContainText('Docker Desktop has its own installer, and you accept its terms when you open it.');
    expect(await document.evaluate((original) => original === window.document)).toBe(true);
    expect(posts).toEqual(['/api/prereqs/installs/herdr', '/api/prereqs/installs/tmux']);
    if (process.env.PAN_6557_SCREENSHOT) await card.screenshot({ path: process.env.PAN_6557_SCREENSHOT });
  } finally {
    await dashboard.stop();
  }
});
