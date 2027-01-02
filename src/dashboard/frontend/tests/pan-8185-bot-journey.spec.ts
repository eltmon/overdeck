/**
 * PAN-8185 WI-4: the whole way of a person with a bot, on a desktop and on a phone, and what a link shows to somebody who may not see it.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`, which is a fresh
 * profile without any account. That server is a peer, so it wakes no bot and starts no agent: what the bot, its worker and the teammate do
 * is put into its records. All names and texts are made up, so the pictures hold nothing private.
 *
 * It uses no real phone and no push service. Those stay open live checks in docs/managed-bots/parity.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8185';
const PROJECT = 'zbw-site';
const SECRET = 'Three changes landed this week';
const QUESTION = 'Which release gets the repair?';
const ORG = '3f2a7c1e-5b64-4d1a-9c52-8e0d6b7a1f01';
// The teammate. Keep a letter in the name that no hex digit has: the notification is searched for the name, random IDs included (PAN-8495).
const PERSON = 'nora';
const PERSON_ID = '7b1d9e42-0c3f-4a8e-b6d5-2f4c8a9e3d02';
const ELSE = 'c94e6a10-71d2-4f3b-8a05-6d1b3e7f9c03';
let dashboard: IsolatedDashboard | null = null;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
  const path = join(dashboard.home, 'made-up-site');
  mkdirSync(path);
  writeFileSync(join(dashboard.home, 'projects.yaml'), `projects:\n  ${PROJECT}:\n    name: Site\n    path: ${path}\n    issue_prefix: ZBW\n    issue_tracker: linear\n`);
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  dashboard = null;
});

const DEVICES = {
  desk: { viewport: { width: 1280, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
} as const;
type Device = keyof typeof DEVICES;
const pathOf = (device: Device) => (device === 'desk' ? '/bots' : '/m/bots');
/** The keyboard at the desk, a finger on the phone. */
const go = (device: Device, control: Locator) => (device === 'desk' ? control.press('Enter') : control.tap());
const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const open = (page: Page, path: string) => page.goto(`${dashboard!.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });

/** The bot answers a teammate, and that answer waits for the operator. */
async function askAsTeammate(botId: string, slug: string): Promise<{ step: string; grant: string }> {
  const { confirmManagedBotBoundary, insertManagedBotGrant, startManagedBotJob } = await import('../../../lib/overdeck/managed-bot-authority-records.js');
  const { admissionManagedBotAuthority, defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const { effectsManagedBotAuthority } = await import('../../server/services/managed-bots/authority-effects.js');
  const runner = { kind: 'agent' as const, id: `agent-${slug}` };
  let job = '';
  const admission = admissionManagedBotAuthority({ ...defaultManagedBotAdmissionDeps(), jobOfSession: (_kind: string, id: string) => (id === runner.id ? job : null) });
  const grant = `mbg_${slug}`;
  insertManagedBotGrant({ id: grant, botId, principal: { kind: 'member', id: `${ORG}/${PERSON_ID}`, label: PERSON }, rights: ['view', 'request'], projects: null }, null, Date.now());
  const person = { kind: 'member' as const, tokenId: `t-${PERSON}`, userId: PERSON_ID, orgId: ORG, login: PERSON, scopes: [] };
  const filed = await admission.request({ via: 'credential', credential: person }, botId, { text: 'Sum up the week', operationId: `${PERSON}-${slug}-01` });
  job = (filed.body as { job: { id: string } }).job.id;
  startManagedBotJob(job, runner, Date.now());
  confirmManagedBotBoundary(runner);
  const session = { kind: 'token' as const, tokenId: `t-${runner.id}`, scopes: ['tell' as const], agentId: runner.id, agentKind: 'agent' as const };
  const asked = await effectsManagedBotAuthority(admission).propose(session, { action: 'reply', resource: 'thread', args: { text: `${SECRET}.` }, operationId: `step-${slug}-0` });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return { step: (asked.body as { effect: { id: string } }).effect.id, grant };
}

/** The bot has a worker on the work that was sent to it, and a question about it. */
async function workOn(botId: string, chatId: string, slug: string): Promise<{ work: string; item: string; question: string }> {
  const works = await import('../../../lib/overdeck/managed-bot-work-records.js');
  const items = await import('../../../lib/overdeck/managed-bot-item-records.js');
  const { insertAgentQuestion } = await import('../../../lib/overdeck/agent-question-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const [work] = works.listManagedBotWorkOf({ chatId });
  const at = Date.now();
  works.insertManagedBotWorkTasks(work!.id, `mbj_${slug}`, [{ name: 'page', brief: 'Made up' }, { name: 'check', brief: 'Made up', kind: 'review', after: ['page'] }], at);
  works.changeManagedBotWorkTask(work!.id, 'page', { workerId: `agent-${work!.issueId!.toLowerCase()}-w1` });
  const question = `q-${slug}`;
  const item = `mbi_${Buffer.from(slug.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  insertAgentQuestion({
    id: question, title: QUESTION, context: 'Made up.', choices: [{ label: 'This one', effect: 'It goes out today.' }, { label: 'The next one', effect: 'It is tested for a week.' }],
    recommended: null, careful: false, allowFreeAnswer: false, link: null, askerKind: 'conversation', askerId: `mbot-${slug}`, issueId: null, createdAtMs: at,
  });
  items.insertManagedBotItem({
    id: item, botId, hostId, hostIsLocal: true, title: `Repair the calendar of ${slug}`, urgent: false, dueAtMs: null, projectKey: PROJECT, owner: { kind: 'operator', id: hostId, label: 'You' }, installation: 'local', source: 'dashboard',
    chatId, jobId: null, thread: null, event: null, issueId: work!.issueId, pullRequest: null,
  }, items.OVERDECK_ITEM_ACTOR, { id: `seed-${slug}-item`, fingerprint: slug }, at);
  items.changeManagedBotItem(item, 1, items.OVERDECK_ITEM_ACTOR, { id: `seed-${slug}-ask`, fingerprint: 'ask' }, at, () => ({ action: 'ask', patch: { state: 'needs-you', decision: { kind: 'question', id: question } } }));
  return { work: work!.id, item, question };
}

interface Made { bot: string; chat: string; work: string; item: string; step: string }
const made = {} as Record<Device, Made>;

for (const [device, name, issue] of [['desk', 'Wide doctor', 'ZBW-12'], ['phone', 'Small doctor', 'ZBW-13']] as const) {
  test(`${device}: from a job to a bot that works, and its access taken away`, async ({ browser }) => {
    const context = await browser.newContext(DEVICES[device]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const outside: string[] = [];
    const home = dashboard!.baseUrl;
    page.on('request', (request) => { if (/^https?:/.test(request.url()) && !request.url().startsWith(home)) outside.push(new URL(request.url()).host); });
    const base = pathOf(device);
    const slug = name.toLowerCase().replace(' ', '-');
    const press = (control: Locator) => go(device, control);
    const fits = async (step: string) => {
      expect(await isTooWide(page), step).toBeLessThanOrEqual(0);
      await page.screenshot({ path: join(SHOT_DIR, `${device}-${step}.png`) });
    };

    // The first useful thing: what the job would do, before there is a bot, an account or a question to answer.
    await open(page, `${base}?view=library`);
    const library = page.getByTestId('bot-library');
    await press(library.getByRole('button', { name: 'Look at it: CI Doctor' }));
    await expect(library.getByRole('region', { name: /An example of CI Doctor/ })).not.toBeEmpty({ timeout: 30_000 });
    await expect(library.getByTestId('bot-job-facts')).toContainText('It gets no account, no tool and no right to approve.');
    if (device === 'desk') expect((await (await page.request.get(`${dashboard!.baseUrl}/api/managed-bots`)).json() as { bots: unknown[] }).bots).toEqual([]);
    expect(outside).toEqual([]);
    await fits('preview');

    // Creation from the template.
    const form = library.getByRole('form', { name: 'Make the bot' });
    await form.getByLabel('Name').fill(name);
    await press(form.getByRole('button', { name: 'Make the bot' }));
    await expect(page).toHaveURL(/bot=mb_.*chat=home/, { timeout: 30_000 });
    const bot = new URL(page.url()).searchParams.get('bot')!.split('/').at(-1)!;

    // Another runtime. The work that follows uses it.
    await open(page, `${base}?bot=${bot}&view=home`);
    await press(page.getByRole('button', { name: `Edit ${name}`, exact: true }));
    const edit = page.getByRole('form', { name: `Edit ${name}` });
    await press(edit.getByRole('button', { name: /^Model / }));
    await press(edit.getByRole('button', { name: /^Claude Haiku 5\.5 \(/ }));
    await expect(edit.getByTestId('managed-bot-preview')).toContainText('claude-haiku-5-5', { timeout: 15_000 });
    await press(edit.getByRole('button', { name: 'Save changes' }));
    await expect(page.getByText(new RegExp(`^${name} is saved on `))).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bot-runs-as')).toContainText('claude-haiku-5-5');
    await fits('runtime');

    // Work from a tracker.
    await open(page, `${base}?${new URLSearchParams({ send: `https://linear.app/example/issue/${issue}/made-up` })}`);
    const send = page.getByTestId('send-bot-work');
    await send.getByRole('radio', { name }).check({ timeout: 30_000 });
    await send.getByRole('textbox', { name: 'Note (optional)' }).fill('Look at Safari first.');
    await press(send.getByRole('button', { name: 'Send', exact: true }));
    // A phone has one line for it, which opens the job.
    const sent = device === 'desk' ? page.getByTestId('bot-chat').getByText(`Sent from ${issue}`) : page.getByTestId('bot-work-line').getByText(`Work: ${issue}`);
    await expect(sent.first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Look at Safari first.')).toBeVisible();
    const chat = new URL(page.url()).searchParams.get('chat')!;
    const { work, item } = await workOn(bot, chat, slug);
    const { step } = await askAsTeammate(bot, slug);
    made[device] = { bot, chat, work, item, step };

    // A search goes through a folded folder.
    await open(page, base);
    const nav = page.getByRole('navigation', { name: 'Bots, rooms and folders' });
    const openList = async () => { if (device === 'desk' && !(await nav.isVisible())) await press(page.getByRole('button', { name: 'Bots, rooms and folders' })); };
    await expect(nav.or(page.getByRole('button', { name: 'Bots, rooms and folders' })).first()).toBeVisible({ timeout: 30_000 });
    await openList();
    const row = (label: string) => nav.getByRole('list', { name: 'All', exact: true }).locator('[data-bot-row]').filter({ has: page.getByText(label, { exact: true }) });
    const folder = `${device} folder`;
    await press(nav.getByRole('button', { name: 'Add', exact: true }));
    await press(page.getByRole('menuitem', { name: 'New folder' }));
    await page.getByRole('textbox', { name: 'Name of the folder' }).fill(folder);
    await page.getByRole('textbox', { name: 'Name of the folder' }).press('Enter');
    // The saved folder takes the focus, which closes a menu that is already open.
    await expect(row(folder)).toBeFocused();
    await press(nav.getByRole('button', { name: `Actions for ${name}`, exact: true }));
    await press(page.getByRole('menuitem', { name: `Move to ${folder}`, exact: true }));
    await press(row(folder));
    await expect(row(folder)).toHaveAttribute('aria-expanded', 'false');
    await expect(row(name)).toHaveCount(0);
    await nav.getByRole('searchbox', { name: 'Search bots and jobs' }).fill(`calendar ${slug}`);
    const found = nav.getByRole('list', { name: 'Found' }).getByRole('button');
    await expect(found.first()).toBeVisible();
    await fits('found');
    await press(found.first());
    await expect(page.getByRole('heading', { name: `Repair the calendar of ${slug}` })).toBeVisible({ timeout: 15_000 });

    // The worker, from the job.
    await open(page, `${base}?bot=${bot}&view=work`);
    await press(page.locator(`[data-job="${work}"]`));
    const job = page.getByTestId('bot-job');
    await expect(job.getByTestId('bot-work-task')).toHaveCount(2, { timeout: 15_000 });
    await expect(job.getByText(QUESTION).first()).toBeVisible();
    await fits('job');
    await press(job.getByRole('link', { name: 'Open the worker page' }));
    if (device === 'desk') await expect(page.getByTestId('issue-drawer').or(page.getByRole('dialog')).first()).toBeVisible({ timeout: 15_000 });
    else await expect(page).toHaveURL(new RegExp(`/m/pipeline\\?issue=${issue}`));
    await fits('worker');

    // The notification names nothing, and leads to the step.
    const { pendingItemFromManagedBot, toNotification } = await import('../../../lib/push/classify.js');
    const notification = toNotification(pendingItemFromManagedBot({ id: step, what: 'step', sinceMs: Date.now() }), { includePreview: true, now: new Date().toISOString() });
    for (const word of [name, SECRET, PERSON, issue]) expect(JSON.stringify(notification)).not.toContain(word);
    await open(page, device === 'phone' ? notification.url : notification.url.replace('/m/bots', '/bots'));
    await expect(page.locator(`[data-step="${step}"]`)).toBeFocused({ timeout: 30_000 });
    await expect(page.locator(`[data-step="${step}"]`)).toContainText(SECRET);
    await fits('step');

    // The access goes, and the step that waited for it goes with it.
    const authority = page.getByTestId('managed-bot-authority');
    await press(authority.getByRole('button', { name: `Take away the access of ${PERSON} to ${name}` }));
    await press(page.getByRole('alertdialog').getByRole('button', { name: 'Take away' }));
    await expect(authority.getByText(`${PERSON} cannot ask ${name} any more.`)).toBeVisible();
    await expect(page.locator(`[data-step="${step}"]`)).toHaveCount(0);
    await open(page, `${base}?view=approvals&step=${step}`);
    await expect(page.getByTestId('managed-bot-step-outcome')).toContainText('This step does not wait for you any more.', { timeout: 30_000 });
    await expect(page.locator('body')).not.toContainText(SECRET);
    await fits('access-gone');
    expect(errors).toEqual([]);
    await context.close();
  });
}

test('the phone opens the job of the desk with its question, and one answer ends it on both', async ({ browser }) => {
  const { bot, work } = made.desk;
  const [deskContext, phoneContext] = [await browser.newContext(DEVICES.desk), await browser.newContext(DEVICES.phone)];
  const [desk, phone] = [await deskContext.newPage(), await phoneContext.newPage()];
  await open(desk, `/bots?bot=${bot}&view=work&work=${work}`);
  const answerAt = (page: Page) => page.getByTestId('bot-job').getByRole('button', { name: /^This one/ });
  await expect(answerAt(desk)).toBeVisible({ timeout: 30_000 });

  // Like a person who takes the phone: from its Home, without a link.
  await open(phone, '/m?tab=home');
  await phone.getByRole('button', { name: /^Bots/ }).tap({ timeout: 30_000 });
  await phone.getByRole('searchbox', { name: 'Search bots and jobs' }).fill('Wide doctor');
  await phone.getByRole('list', { name: 'Found' }).getByRole('button', { name: /^Wide doctor/ }).first().tap();
  await phone.getByRole('navigation', { name: 'Pages of Wide doctor' }).getByRole('button', { name: 'Work', exact: true }).tap({ timeout: 30_000 });
  await phone.locator(`[data-job="${work}"]`).tap();
  expect(new URL(phone.url()).search).toBe(new URL(desk.url()).search);
  await expect(phone.getByTestId('bot-job').getByText(QUESTION).first()).toBeVisible({ timeout: 15_000 });
  await expect(answerAt(desk)).toBeVisible();
  await phone.screenshot({ path: join(SHOT_DIR, 'phone-same-job.png') });
  await answerAt(phone).tap();
  await expect(answerAt(phone)).toHaveCount(0, { timeout: 15_000 });
  await expect(answerAt(desk)).toHaveCount(0, { timeout: 15_000 });
  await desk.screenshot({ path: join(SHOT_DIR, 'desk-answered.png') });
  await deskContext.close();
  await phoneContext.close();
});

/** A browser on another computer: the server sees that it is not on this machine. `token` is the sign-in it holds. */
async function outsideBrowser(browser: Browser, device: Device, token: string | null): Promise<BrowserContext> {
  const context = await browser.newContext({ ...DEVICES[device], extraHTTPHeaders: { 'X-Forwarded-For': '203.0.113.9' } });
  if (token !== null) await context.addCookies([{ name: 'overdeck_device', value: token, url: dashboard!.baseUrl }]);
  return context;
}

test('a link shows nothing to a teammate without access, to a device that was removed, or after its time', async ({ browser }) => {
  const { createAccessToken, PHONE_TOKEN_SCOPES, revokeAccessToken } = await import('../../../lib/access-tokens.js');
  const { bot, chat, work, item } = made.desk;
  const { step } = await askAsTeammate(made.phone.bot, 'small-doctor-2');
  const links = { step: `view=approvals&step=${step}`, item: `view=items&item=${item}`, job: `bot=${bot}&view=work&work=${work}`, chat: `bot=${bot}&chat=${chat}` };
  const words = [SECRET, QUESTION, 'Wide doctor', 'Small doctor', 'Repair the calendar', 'Look at Safari first'];
  const leaks = async (page: Page) => { const html = await page.content(); return words.filter((word) => html.includes(word)); };
  const removed = await createAccessToken({ name: 'Old phone', scopes: [...PHONE_TOKEN_SCOPES] });
  const member = await createAccessToken({ name: 'bo', kind: 'member', scopes: [], memberUserId: ELSE, memberLogin: 'bo', orgId: ORG });

  // While it may still see them, the device has the links open. So an empty page below is a refusal and no broken link.
  const device = await outsideBrowser(browser, 'phone', removed.token);
  const phone = await device.newPage();
  await open(phone, `/m/bots?${links.step}`);
  await expect(phone.locator(`[data-step="${step}"]`)).toContainText(SECRET, { timeout: 30_000 });
  await revokeAccessToken(removed.record.id);
  await expect.poll(async () => (await device.request.get(`${dashboard!.baseUrl}/api/managed-bots/authority`)).status(), { timeout: 20_000 }).toBe(401);

  const teammate = { desk: await outsideBrowser(browser, 'desk', member.token), phone: await outsideBrowser(browser, 'phone', member.token) };
  await expect.poll(async () => (await teammate.desk.request.get(`${dashboard!.baseUrl}/api/managed-bots/authority`)).status(), { timeout: 20_000 }).toBe(403);
  for (const [what, query] of Object.entries(links)) {
    for (const [who, context, base] of [['removed', device, '/m/bots'], ['teammate', teammate.desk, '/bots'], ['teammate', teammate.phone, '/m/bots']] as const) {
      const page = await context.newPage();
      const answers: string[] = [];
      page.on('response', async (response) => { if (response.url().includes('/api/')) answers.push(await response.text().catch(() => '')); });
      await open(page, `${base}?${query}`);
      // Until everything that the page asks for has been answered.
      await page.waitForTimeout(2_500);
      expect(await leaks(page), `${who}, ${what}, ${base}`).toEqual([]);
      expect(words.filter((word) => answers.join('\n').includes(word)), `the answers to ${who}, ${what}`).toEqual([]);
      if (what === 'step') await page.screenshot({ path: join(SHOT_DIR, `${who}${base.replaceAll('/', '-')}.png`) });
      await page.close();
    }
  }
  await device.close();

  // PAN-8446: the teammate reads that they have no access, and at no moment that the server cannot be reached.
  const NO_ACCESS = 'You have no access to this page. Ask the person who runs this Overdeck.';
  const refusalIn = (page: Page) => page.getByTestId('bots-missing').getByRole('alert');
  for (const width of [1440, 390]) {
    const page = await teammate.desk.newPage();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    // The page is right before the second refusal and again at each poll, so the screen of a lost server is watched for all the time.
    await page.addInitScript(() => {
      new MutationObserver(() => { if (document.body?.textContent?.includes("Can't reach the Overdeck server")) (window as unknown as { saidUnreachable?: true }).saidUnreachable = true; })
        .observe(document, { subtree: true, childList: true, characterData: true });
    });
    let refusals = 0;
    let lostProbes = 0;
    page.on('response', (response) => { if (new URL(response.url()).pathname === '/api/version' && response.status() === 403) refusals += 1; });
    page.on('requestfailed', (request) => { if (new URL(request.url()).pathname === '/api/health') lostProbes += 1; });
    await open(page, `/bots?${links.step}`);
    await expect.poll(() => refusals, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
    // A probe that got no answer shows that screen rightly (docs/TESTING.md, PAN-7000).
    if (lostProbes === 0) expect(await page.evaluate(() => (window as unknown as { saidUnreachable?: true }).saidUnreachable ?? false), `${width} px`).toBe(false);
    await expect(refusalIn(page)).toHaveText(NO_ACCESS);
    expect(await isTooWide(page), `${width} px`).toBeLessThanOrEqual(0);
    expect(await leaks(page), `${width} px`).toEqual([]);
    await page.screenshot({ path: join(SHOT_DIR, `teammate-no-access-${width}.png`) });
    await page.close();
  }
  const phonePage = await teammate.phone.newPage();
  await open(phonePage, `/m/bots?${links.step}`);
  await expect(refusalIn(phonePage)).toHaveText(NO_ACCESS);
  await phonePage.screenshot({ path: join(SHOT_DIR, 'teammate-no-access-phone.png') });

  await teammate.desk.close();
  await teammate.phone.close();

  // The time of the step is over. Its words are gone for the operator too.
  const { managedBotAuthorityDatabase } = await import('../../../lib/overdeck/managed-bot-authority-records.js');
  const { reconcileManagedBotEffects } = await import('../../../lib/overdeck/managed-bot-effect-records.js');
  managedBotAuthorityDatabase().prepare('UPDATE managed_bot_effects SET expires_at = ? WHERE id = ?').run(Date.now() - 1, step);
  reconcileManagedBotEffects('journey', Date.now());
  const operator = await (await browser.newContext(DEVICES.phone)).newPage();
  await open(operator, `/m/bots?${links.step}`);
  await expect(operator.getByTestId('managed-bot-step-outcome')).toContainText('waited too long', { timeout: 30_000 });
  await expect(operator.locator('body')).not.toContainText(SECRET);
  await operator.screenshot({ path: join(SHOT_DIR, 'phone-expired.png') });
  await operator.context().close();
});
