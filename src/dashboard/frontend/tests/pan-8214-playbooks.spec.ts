// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8214: playbooks on the real Agents page of an isolated dashboard, at desktop and phone width. The playbook is a real file, the
 * tags are those of the real roles and the preview is the real one. The runs are stubbed, because a real one would start an agent.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { DelegationLogRecord, PlaybookRun } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

const PLAYBOOK = `version: 1
id: mobile-feature
title: Build a screen for the phone app
inputs:
  ticket: { type: link, about: The ticket with the request. }
steps:
  - id: build
    requires: [made-up-tag]
    uses: [ticket]
    task: Build the screen.
    evidence: { pull_request: link }
output: { title: A tested screen, evidence: [build.pull_request] }
`;
const STEP = { attempt: 1, startedAt: null, endedAt: null };
const RUN: PlaybookRun = {
  id: 'pbr_1', revision: 3, playbook: { id: 'mobile-feature', title: 'Build a screen for the phone app', revision: 1, from: 'the operator' }, issueId: 'PAN-1', projectKey: null, requestedBy: 'agent-pan-1', state: 'waiting',
  steps: [
    { ...STEP, id: 'design', state: 'accepted', agent: { id: 'a', name: 'ana' }, workerId: 'w1', delegationId: 'dlg_1', evidence: { screens: 'https://design.example/a-long-address/for-the/screens-of-the-phone-app' } },
    { ...STEP, id: 'build', state: 'accepted', agent: { id: 'b', name: 'worker' }, workerId: 'w2', delegationId: 'dlg_2', evidence: { pull_request: 'https://git.example/pull/7' } },
    { ...STEP, id: 'check', state: 'asking', agent: null, workerId: null, delegationId: null, evidence: {} },
  ],
  question: { step: 'check', kind: 'start', text: 'May check start?', digest: 'd' }, decisions: [], stop: null, triesLeft: 0, result: { title: 'A tested screen', evidence: [], unresolved: [] }, startedAt: '2027-01-01T00:00:00.000Z', endedAt: null,
};
const job = (id: string, step: string): DelegationLogRecord => ({
  id, revision: 1, direction: 'sent', route: 'local', parentId: null, caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' }, callerModel: null, projectKey: null, issueId: 'PAN-1', target: { kind: 'local', id: step, label: step }, targetModel: null,
  capabilities: [step], selection: { kind: 'matched', rule: 'capability-match', ruleVersion: 1, override: null, candidates: [], routeRef: null }, playbook: { id: 'mobile-feature', revision: 1, run: 'pbr_1', step }, workerId: `worker-${step}`,
  summary: `Do the ${step}.`, hasText: false, state: 'ended', queue: null, outcome: 'completed', reason: null, decisions: [], attempts: 1, requestedAt: '2027-01-01T00:00:00.000Z', startedAt: '2027-01-01T00:00:00.000Z', endedAt: '2027-01-01T00:01:00.000Z',
  durationMs: 60_000, usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null },
});

let dashboard: IsolatedDashboard;
const folder = () => join(dashboard.home, 'context', 'playbooks');
const area = (page: Page) => page.locator('[data-component="playbooks-view"]');
const open = (page: Page, view = 'playbooks') => page.goto(`${dashboard.baseUrl}/agents?view=${view}`, { waitUntil: 'domcontentloaded' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => dashboard?.stop());
test.beforeEach(async ({ page }) => {
  rmSync(join(folder(), 'feature.yaml'), { force: true });
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
  });
});
test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`goes from nothing to a preview that names the missing role (${name})`, async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize(size);
    await open(page);
    await expect(area(page)).toContainText('Nothing has run yet.', { timeout: 20_000 });
    await expect(area(page)).toContainText('There is no playbook yet.');
    await expect(page.getByTestId('agents-view-link-playbooks')).toBeInViewport({ ratio: 1 });
    // On a phone the views scroll beside Start agent, and the open one is in sight.
    await expect(page.getByRole('button', { name: 'Start agent' })).toBeInViewport({ ratio: 1 });
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('empty.png') });

    mkdirSync(folder(), { recursive: true });
    writeFileSync(join(folder(), 'feature.yaml'), PLAYBOOK);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const toggle = area(page).getByRole('button', { name: /^Build a screen for the phone app/ });
    await toggle.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(area(page).getByRole('list', { name: 'Who would get each step' })).toContainText('Nobody has made-up-tag.');
    await expect(area(page)).toContainText('Nothing was started.');
    await expect(area(page).getByRole('button', { name: /^Start version/ })).toHaveCount(0);
    await noSideScroll(page);

    // The same with a text that is not saved, and with the tag of a role that is there.
    await area(page).getByRole('button', { name: 'Check a text that is not saved' }).click();
    await area(page).getByLabel('The text of a playbook').fill('id: broken\nsteps: {{ now }}\n');
    await area(page).getByRole('button', { name: 'Check', exact: true }).click();
    await expect(area(page).getByRole('form', { name: 'Check a text that is not saved' }).getByRole('list', { name: 'To correct' })).toBeVisible();
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('preview.png'), fullPage: true });
    expect((await (await page.request.get(`${dashboard.baseUrl}/api/playbooks/runs`)).json() as { runs: unknown[] }).runs).toEqual([]);
  });

  test(`shows a run with its decision, and the same run in the log (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const answers: unknown[] = [];
    await page.route('**/api/playbooks/runs**', (route) => route.fulfill({ json: { runs: [RUN], mayDecide: true } }));
    await page.route('**/api/playbooks/runs/pbr_1/decide', (route) => { answers.push(route.request().postDataJSON()); return route.fulfill({ json: { run: RUN } }); });
    await page.route('**/api/agent-directory/log?**', (route) => route.fulfill({ json: { records: [job('dlg_2', 'build'), job('dlg_1', 'design')], nextCursor: null } }));
    await open(page);
    const yes = area(page).getByRole('button', { name: 'Yes, start it' });
    await expect(yes).toBeVisible({ timeout: 20_000 });
    if (name === 'phone') expect((await yes.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('decision.png') });
    await yes.press('Enter');
    await expect.poll(() => answers).toEqual([{ digest: 'd', approve: true }]);

    await page.getByTestId('agents-view-link-log').click();
    const group = page.locator('[data-component="delegation-run"]');
    await expect(group.locator('[data-component="delegation-step"]')).toHaveCount(3);
    await expect(group).toContainText('1. design');
    await expect(group.getByRole('link', { name: 'git.example/pull/7' })).toBeVisible();
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('log.png') });
    await group.getByRole('link', { name: /^Open the run/ }).click();
    await expect(page).toHaveURL(/view=playbooks&run=pbr_1/);
    await expect(area(page).getByRole('list', { name: 'Steps' })).toBeVisible();
  });

  test(`says offline and private (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/playbooks**', (route) => route.abort());
    await open(page);
    await expect(area(page)).toContainText('The playbooks could not be loaded.', { timeout: 20_000 });
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/playbooks**');
    await area(page).getByRole('button', { name: 'Try again' }).last().press('Enter');
    await expect(area(page)).toContainText('There is no playbook yet.');

    await page.route('**/api/playbooks**', (route) => route.fulfill({ status: 403, json: { error: 'secret-agent' } }));
    await open(page);
    await expect(page.getByText('The playbooks are private.')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('body')).not.toContainText('secret-agent');
  });
}
