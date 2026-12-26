/**
 * Project Home's Spend this week fact, end to end (PAN-6894, issue AC 4).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), as pan-5187-code-pane.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from
 * `dist`.
 *
 * Data: the cost log path is derived from `HOME`, so the fake home's
 * `OVERDECK_HOME` is `fakeHome/.overdeck`, matching the real on-disk layout.
 * Two throwaway git repositories register two projects: `spend` (issue
 * prefix SPD, one $12 cost event) and `empty` (issue prefix EMP, no events).
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isGet, nextLoadResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
let fakeHome: string;
let spendRepo: string;
let emptyRepo: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function initRepo(prefix: string): string {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), `pan-6894-${prefix}-repo-`)));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'uat');
  git(repo, 'config', 'user.email', 'uat@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, 'README.md'), `# ${prefix}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

function costEvent(cost: number, ageMs: number): string {
  return JSON.stringify({
    ts: new Date(Date.now() - ageMs).toISOString(),
    type: 'cost', agentId: 'agent-spd-1', issueId: 'SPD-1', sessionType: 'work',
    provider: 'anthropic', model: 'claude-sonnet-4-6', input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost,
  });
}

test.beforeAll(async () => {
  fakeHome = mkdtempSync(path.join(tmpdir(), 'pan-6894-home-'));
  spendRepo = initRepo('spend');
  emptyRepo = initRepo('empty');

  const overdeckHome = path.join(fakeHome, '.overdeck');
  mkdirSync(path.join(overdeckHome, 'costs'), { recursive: true });
  writeFileSync(
    path.join(overdeckHome, 'projects.yaml'),
    `projects:\n` +
    `  spend:\n    name: spend\n    path: ${spendRepo}\n    issue_prefix: SPD\n` +
    `  empty:\n    name: empty\n    path: ${emptyRepo}\n    issue_prefix: EMP\n`,
  );
  writeFileSync(path.join(overdeckHome, 'costs', 'events.jsonl'), `${costEvent(12, 60_000)}\n`);

  dashboard = await startIsolatedDashboard({ home: overdeckHome, env: { HOME: fakeHome } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  for (const repo of [spendRepo, emptyRepo]) if (repo) rmSync(repo, { recursive: true, force: true });
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
});

/** The page load's spend read whose week total is `week` (PAN-7031). */
const spendRead = (page: Page, week: number) => nextLoadResponse(page, isGet('/api/costs/summary'), async (response) =>
  (await response.json().catch(() => null) as { week?: { totalCost?: number } } | null)?.week?.totalCost === week);

const spendFact = (page: Page) => page.locator('[data-fact="Spend this week"] [data-fact-value]');

test('shows the project spend, including a figure that updates after an appended event (PAN-6894)', async ({ page }) => {
  const first = spendRead(page, 12);
  await page.goto(`${dashboard.baseUrl}/command-deck/spend`);
  await first;
  await expect(spendFact(page)).toHaveText('$12.00');

  appendFileSync(path.join(fakeHome, '.overdeck', 'costs', 'events.jsonl'), `${costEvent(3, 30_000)}\n`);
  const second = spendRead(page, 15);
  await page.reload();
  await second;
  await expect(spendFact(page)).toHaveText('$15.00');
});

test('shows $0.00, not unavailable, for a project with no cost events (PAN-6894)', async ({ page }) => {
  const read = spendRead(page, 0);
  await page.goto(`${dashboard.baseUrl}/command-deck/empty`);
  await read;
  const fact = page.locator('[data-fact="Spend this week"]');
  await expect(spendFact(page)).toHaveText('$0.00');
  await expect(fact).not.toContainText('unavailable');
  await expect(fact).not.toContainText('—');
});
