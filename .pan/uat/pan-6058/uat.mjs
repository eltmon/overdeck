// PAN-6058 WI-25: fixture-mode UAT against an isolated dashboard. Never the live :3011 one,
// never a real login: HOME and CODEX_HOME point at empty temp dirs, and the server runs in
// plan-usage fixture mode (every S5 action answers from the fixture).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const OUT = join(REPO, '.pan/uat/pan-6058');
const { chromium } = await import(join(REPO, 'node_modules/playwright/index.mjs'));

const work = mkdtempSync(join(tmpdir(), 'pan-6058-uat-'));
const fixtureDir = join(work, 'fixture');
const overdeckHome = join(work, 'overdeck-home');
const fakeHome = join(work, 'home');
for (const dir of [fixtureDir, overdeckHome, join(fakeHome, '.codex'), OUT]) mkdirSync(dir, { recursive: true });
execFileSync('node', [join(REPO, 'tests/fixtures/plan-usage/generate.mjs'), fixtureDir]);
const fixture = join(fixtureDir, 'mixed.json');

const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const { port: p } = server.address(); server.close(() => resolve(p)); });
});
if (port === 3011) throw new Error('refusing port 3011');
const base = `http://127.0.0.1:${port}`;
const log = [];
const child = spawn('node', [join(REPO, 'dist/dashboard/server.js')], {
  cwd: REPO,
  env: {
    ...process.env,
    HOME: fakeHome,
    CODEX_HOME: join(fakeHome, '.codex'),
    API_PORT: String(port),
    OVERDECK_HOME: overdeckHome,
    OVERDECK_DISABLE_DEACON: '1',
    OVERDECK_DISABLE_AUTO_MERGE: '1',
    OVERDECK_TERMINAL_BACKEND: 'tmux',
    OVERDECK_TELEMETRY: '0',
    OVERDECK_PLAN_USAGE_FIXTURE: fixture,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (c) => log.push(String(c)));
child.stderr.on('data', (c) => log.push(String(c)));

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

let browser;
try {
  for (let i = 0; i < 240; i += 1) {
    const ok = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (child.exitCode !== null) throw new Error(`server exited:\n${log.join('').slice(-3000)}`);
    await sleep(500);
  }
  // Safety gate: the snapshot must come from the fixture before any action is clicked.
  let snapshot = null;
  for (let i = 0; i < 60 && !snapshot?.providers?.length; i += 1) { snapshot = (await getJson('/api/plan-usage')).body; await sleep(500); }
  const codexNative = snapshot?.providers?.find((p) => p.id === 'codex')?.accounts?.find((a) => a.key === 'codex:native');
  if (codexNative?.source !== 'fixture') throw new Error(`not fixture mode: ${JSON.stringify(codexNative)}`);
  check('server publishes the fixture', true, `port ${port}`);

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${base}/`);
  const usage = page.locator('[data-testid="plan-usage-widget"] button[aria-label="Usage"]').first();
  await usage.waitFor({ timeout: 60_000 });
  const popover = page.locator('#plan-usage-popover');
  const openCodex = async () => {
    if (!(await popover.isVisible().catch(() => false))) await usage.click();
    await popover.locator('[data-testid="plan-usage-pop-row-codex"]').click();
    await popover.locator('[data-testid="plan-usage-detail-codex"]').waitFor();
  };

  // AC1: the Codex drill-in lists native and work with gauges.
  await openCodex();
  const nativeRow = popover.locator('[data-testid="plan-usage-account-codex:native"]');
  const workRow = popover.locator('[data-testid="plan-usage-account-codex:pool:work"]');
  check('drill-in lists codex:native with a gauge', (await nativeRow.locator('[data-testid="plan-usage-account-gauge"]').count()) === 1);
  check('drill-in lists work with a gauge', (await workRow.locator('[data-testid="plan-usage-account-gauge"]').count()) === 1);
  check('check mark starts on native', (await nativeRow.locator('[aria-label="Active account"]').count()) === 1);
  await popover.screenshot({ path: join(OUT, 'drill-codex-accounts.png') });

  // AC2: clicking work moves the check mark, and it stays after the refresh button.
  await workRow.click();
  await workRow.locator('[aria-label="Active account"]').waitFor({ timeout: 15_000 });
  check('check mark moved to work', (await nativeRow.locator('[aria-label="Active account"]').count()) === 0);
  check('work shows pinned, routes first', (await workRow.textContent()).includes('pinned, routes first'));
  await popover.locator('button[aria-label="Back to all providers"]').click();
  await popover.locator('button[aria-label="Refresh rate limits"]').click();
  await sleep(1500);
  await openCodex();
  check('check mark still on work after refresh', (await workRow.locator('[aria-label="Active account"]').count()) === 1);
  await popover.screenshot({ path: join(OUT, 'switched.png') });

  // AC3: Reset now -> dialog -> Reset applied, count 2 -> 1, still 1 after refresh.
  // The drill-in describes the active account; switch back to native, which holds the credits.
  await nativeRow.click();
  await nativeRow.locator('[aria-label="Active account"]').waitFor({ timeout: 15_000 });
  const credits = popover.locator('[data-testid="plan-usage-reset-credits"]');
  check('credits block shows 2', (await credits.textContent()).includes('2 rate-limit resets available'));
  await credits.getByRole('button', { name: 'Reset now' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset Codex limits?' });
  await dialog.waitFor();
  check('dialog shows no email', !(await dialog.textContent()).includes('@'));
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(OUT, 'reset-dialog.png') });
  await dialog.getByRole('button', { name: 'Reset now' }).click();
  await page.getByText('Reset applied').first().waitFor({ timeout: 15_000 });
  await credits.getByText('1 rate-limit reset available').waitFor({ timeout: 15_000 });
  check('Reset applied toast and count 1', true);
  await page.screenshot({ path: join(OUT, 'reset-done.png') });
  await popover.locator('button[aria-label="Back to all providers"]').click();
  await popover.locator('button[aria-label="Refresh rate limits"]').click();
  await sleep(1500);
  await openCodex();
  check('count still 1 after refresh', (await popover.locator('[data-testid="plan-usage-reset-credits"]').textContent()).includes('1 rate-limit reset available'));

  // AC4: /m?tab=usage shows the same provider and percent as GET /api/plan-usage/tightest.
  const tightest = (await getJson('/api/plan-usage/tightest')).body.tightest;
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobile = await phone.newPage();
  await mobile.goto(`${base}/m?tab=usage`);
  const card = mobile.locator('[data-testid="mobile-usage-tightest"]');
  await card.waitFor({ timeout: 60_000 });
  await mobile.waitForTimeout(1000);
  const cardText = await card.textContent();
  const pct = tightest.limitReached ? 100 : Math.round(tightest.usedPercent);
  check('phone tightest matches /tightest', cardText.includes(`${tightest.providerName} · ${tightest.windowLabel}`) && cardText.includes(`${pct}%`),
    `api: ${tightest.providerName} ${tightest.windowLabel} ${pct}% | card: ${cardText}`);
  await mobile.screenshot({ path: join(OUT, 'mobile-usage.png'), fullPage: true });
} catch (err) {
  check('run', false, err instanceof Error ? err.stack : String(err));
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  await sleep(1000);
  if (child.exitCode === null) child.kill('SIGKILL');
  writeFileSync(join(work, 'server.log'), log.join(''));
  console.log(`server log: ${join(work, 'server.log')}`);
  rmSync(overdeckHome, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `${failed.length} FAILED` : 'ALL PASSED');
process.exit(failed.length ? 1 : 0);
