/** What this computer has must not decide a test of the help answer: every part of Overdeck is there, and nothing is being installed. */
import type { Page } from '@playwright/test';
import { fetchForRoute } from './route-teardown.js';

export async function answerAllParts(page: Page): Promise<void> {
  await page.route('**/api/prereqs/installs', async (route) => {
    const fetched = await fetchForRoute(route, async (response) => await response.json() as { targets: Record<string, { block: null; job: unknown }> });
    if (!fetched) return;
    const { targets } = fetched.body;
    for (const part of ['tools', 'herdr', 'tmux']) targets[part] = { block: null, job: { state: 'idle' } };
    await route.fulfill({ json: { ...fetched.body, starting: false } });
  });
  await page.route('**/api/prerequisites*', async (route) => {
    const fetched = await fetchForRoute(route, async (response) => await response.json() as { checks: { found: boolean }[]; backend?: object });
    if (!fetched) return;
    const report = fetched.body;
    for (const check of report.checks) check.found = true;
    await route.fulfill({ json: { ...report, backend: { ...report.backend, available: true } } });
  });
}
