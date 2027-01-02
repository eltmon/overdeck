/**
 * PAN-8187 WI-3: approve, deny, let somebody ask and take it away on the Bots page, at desktop and
 * phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a
 * throwaway `OVERDECK_HOME`. Nothing starts bot jobs yet, so the test files the job and the steps
 * itself, in that home, through the stores and the broker of the server. All people here are made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import type { ManagedBotPrincipal } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8187';
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  dashboard = null;
});

/** A bot, somebody it was refused to, and somebody whose answers need an approval: two of them wait. */
async function seed(name: string): Promise<void> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { confirmManagedBotBoundary, insertManagedBotGrant, startManagedBotJob } = await import('../../../lib/overdeck/managed-bot-authority-records.js');
  const { admissionManagedBotAuthority, defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const { effectsManagedBotAuthority } = await import('../../server/services/managed-bots/authority-effects.js');
  const slug = name.toLowerCase();
  const botId = `mb_${Buffer.from(slug.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  const runner = { kind: 'agent' as const, id: `agent-${slug}` };
  let job = '';
  const deps = { ...defaultManagedBotAdmissionDeps(), jobOfSession: (_kind: string, id: string) => (id === runner.id ? job : null) };
  const admission = admissionManagedBotAuthority(deps);
  const effects = effectsManagedBotAuthority(admission);
  const hostId = await deps.selfId();
  insertManagedBot({
    id: botId, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: slug, name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: `create-bot-${slug}`, fingerprint: slug }, Date.now());
  const member = (login: string) => ({ via: 'credential' as const, credential: { kind: 'member' as const, tokenId: `t-${login}`, userId: login, orgId: 'org', login, scopes: [] } });
  const ada: ManagedBotPrincipal = { kind: 'member', id: 'org/ada', label: 'ada' };
  insertManagedBotGrant({ id: `mbg_${slug}`, botId, principal: ada, rights: ['view', 'request'], projects: null }, null, Date.now());
  expect((await admission.request(member('bo'), botId, { text: 'Hello', operationId: `bo-${slug}-01` })).status).toBe(403);
  const filed = await admission.request(member('ada'), botId, { text: 'Sum up the week', operationId: `ada-${slug}-01` });
  job = (filed.body as { job: { id: string } }).job.id;
  startManagedBotJob(job, runner, Date.now());
  confirmManagedBotBoundary(runner);
  const session = { kind: 'token' as const, tokenId: `t-${runner.id}`, scopes: ['tell' as const], agentId: runner.id, agentKind: 'agent' as const };
  for (const [index, text] of ['Three changes landed this week.', `A long line: ${'word'.repeat(80)}`].entries()) {
    expect((await effects.propose(session, { action: 'reply', resource: 'thread', args: { text }, operationId: `step-${slug}-${index}` })).status).toBe(202);
  }
}

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: approve once, deny, let ask and take away at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const section = page.getByTestId('managed-bot-authority');
    const steps = section.getByTestId('managed-bot-step').filter({ hasText: name });
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await expect(section.getByText('Nothing waits for you.')).toBeVisible({ timeout: 30_000 });
    await shot('empty');

    await seed(name);
    await expect(steps).toHaveCount(2, { timeout: 20_000 });
    await expect(steps.first()).toContainText('ada (org/ada), through team');
    await expect(steps.first()).toContainText('Three changes landed this week.');
    await shot('waiting');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    await steps.first().getByRole('button', { name: `Approve once: reply for ${name}` }).press('Enter');
    await expect(section.getByText('You approved reply. It is done.')).toBeVisible();
    await expect(section.getByRole('heading', { name: 'Requests and approvals' })).toBeFocused();
    await expect(steps).toHaveCount(1);
    await steps.first().getByRole('button', { name: `Deny reply for ${name}` }).press('Enter');
    await expect(section.getByText('You denied reply. ada sees only that a step was not allowed.')).toBeVisible();
    await expect(section.getByText('Nothing waits for you.')).toBeVisible();

    await section.getByRole('button', { name: `Let them ask: bo, ${name}` }).press('Enter');
    const form = section.getByRole('form', { name: `Let bo ask ${name}` });
    await expect(form.getByRole('checkbox', { name: `${name} may answer bo without asking you` })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await section.getByRole('button', { name: `Let them ask: bo, ${name}` }).press('Enter');
    await shot('form');
    await form.getByRole('button', { name: 'Let them ask' }).press('Enter');
    await expect(section.getByText(new RegExp(`^bo can ask ${name} now\\.`))).toBeVisible();

    await section.getByRole('button', { name: `Take away the access of bo to ${name}` }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Take away' }).press('Enter');
    await expect(section.getByText(`bo cannot ask ${name} any more.`)).toBeVisible();
    await section.getByText('Record', { exact: true }).press('Enter');
    await expect(section.getByRole('list', { name: 'Record' }).getByText(`You took away the access of bo to ${name}.`)).toBeVisible();
    await shot('record');

    await context.setOffline(true);
    await expect(section.getByText(/These requests may be old/)).toBeVisible({ timeout: 20_000 });
    await expect(section.getByRole('button', { name: `Take away the access of ada to ${name}` })).toBeVisible();
    await shot('offline');
    await context.close();
  });
}
