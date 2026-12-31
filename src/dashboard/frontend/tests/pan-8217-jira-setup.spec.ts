/**
 * PAN-8217: from the line at the top of the dashboard to a working Jira site, against an isolated
 * dashboard (its own temp `OVERDECK_HOME` and port, never the operator's live one).
 *
 * The first test stubs no Overdeck route: a loopback server stands in for Jira and accepts one e-mail
 * and token. The others answer the tracker, integration and account reads here, because their states
 * need overdeck.ai. Every request of the page to another host is blocked. Pictures go to
 * `test-results/pan-8217/` and are not committed.
 *
 * `npm run build` first: the fixture serves `dist`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Browser, type Page, type Request, type Response } from '@playwright/test';

import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isGet, nextLoadResponse, nextResponse } from './fixtures/next-response.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

const SHOT_DIR = join('test-results', 'pan-8217');
const EMAIL = 'ada@example.com';
const RIGHT = 'the-right-one';
const SITE = 'https://acme.atlassian.net';
const SIGN_IN = 'https://overdeck.example/i/jira/install';
const LIST = '/api/anywhere/integrations';
// PAN-8286: a press that opens Settings also loads its code and its settings, which can outlast the 5 s
// of a check. So the tests wait for the answer that brings a state, and only then check the page.
const isPost = (pathname: string) => (request: Request): boolean =>
  request.method() === 'POST' && new URL(request.url()).pathname === pathname;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let jira: Server;
let jiraSite: string;
let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  jira = createServer((request, response) => {
    const known = request.headers.authorization === `Basic ${Buffer.from(`${EMAIL}:${RIGHT}`).toString('base64')}`;
    const status = !known ? 401 : request.url === '/rest/api/3/myself' ? 200 : 404;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(status === 200 ? { accountId: 'ada', displayName: 'Ada', emailAddress: EMAIL } : {}));
  });
  await new Promise<void>((done) => jira.listen(0, '127.0.0.1', done));
  jiraSite = `http://127.0.0.1:${(jira.address() as AddressInfo).port}`;

  const home = mkdtempSync(join(tmpdir(), 'pan-8217-home-'));
  const project = join(home, 'acme');
  mkdirSync(project);
  // A loopback address counts as Data Center unless the project says otherwise.
  writeFileSync(join(home, 'projects.yaml'), `projects:
  acme:
    name: Acme
    path: ${project}
    tracker: jira
    issue_prefix: ACME
    jira:
      site: ${jiraSite}
      deployment: cloud
`);
  // The fixture hands on the environment of the host, whose Jira must not be used here.
  dashboard = await startIsolatedDashboard({ home, env: { JIRA_API_TOKEN: '', JIRA_EMAIL: '', JIRA_BASE_URL: '' } });
});
test.afterAll(async () => {
  await dashboard?.stop();
  await new Promise((done) => (jira ? jira.close(done) : done(undefined)));
});

async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
  const { host } = new URL(dashboard.baseUrl);
  await context.route((url) => /^https?:$/.test(url.protocol) && url.host !== host, (route) => (
    route.request().url().startsWith(SIGN_IN)
      ? route.fulfill({ contentType: 'text/html', body: '<title>Atlassian</title>' })
      : route.abort()));
  return context.newPage();
}
const box = (page: Page) => page.locator('#tracker-keys-connect-jira');
const inLine = (page: Page, site: string) => page.locator(`p[data-jira-site="${site}"]`);

/** Whether this `/api/page-status` answer says that every Jira site has its token. */
async function saysTokenSaved(response: Response): Promise<boolean> {
  const { feeds } = await response.json() as { feeds: { trackerStatus?: { configured: Array<{ jiraSites?: Array<{ state: string }> }> } } };
  const sites = feeds.trackerStatus?.configured.flatMap((tracker) => tracker.jiraSites ?? []) ?? [];
  return sites.length > 0 && sites.every((site) => site.state === 'token');
}

test('a wrong and then a right API token, with nothing of Overdeck stubbed', async ({ browser }) => {
  const page = await newPage(browser);
  await page.goto(dashboard.baseUrl, { waitUntil: 'domcontentloaded' });
  const line = inLine(page, jiraSite);
  await expect(line).toContainText('This site has no Jira sign-in or API token.', { timeout: 60_000 });
  const list = nextResponse(page, isGet(LIST));
  await line.getByRole('button', { name: 'Add an API token' }).click();

  await expect(page).toHaveURL(/\/settings/);
  await list;
  await expect(box(page)).toBeInViewport();
  await expect(box(page).getByLabel('Jira site')).toHaveValue(jiraSite);
  await page.screenshot({ path: join(SHOT_DIR, 'form.png') });

  // The page cannot know that this address is a Cloud site, so it names the token as for Data Center.
  const token = box(page).getByLabel('Personal access token');
  await box(page).getByLabel('E-mail').fill(EMAIL);
  await token.fill('a-wrong-one');
  const refused = nextResponse(page, isPost('/api/trackers/jira/token'));
  await box(page).getByRole('button', { name: 'Check and save' }).click();
  await refused;
  await expect(box(page).getByRole('alert')).toBeVisible();
  await expect(token).toHaveAttribute('aria-invalid', 'true');
  await expect(line).toBeVisible();
  await page.screenshot({ path: join(SHOT_DIR, 'refused.png') });

  await token.fill(RIGHT);
  const saved = nextResponse(page, isPost('/api/trackers/jira/token'));
  // The reload below waits for this: right after a save, a reload can leave the line (#8290).
  const tokenStatus = nextResponse(page, isGet('/api/page-status'), saysTokenSaved);
  await box(page).getByRole('button', { name: 'Check and save' }).click();
  await saved;
  await expect(box(page).getByText(`Signed in to ${new URL(jiraSite).host} as Ada. The token is saved.`)).toBeVisible();
  await expect(line).toHaveCount(0);
  await page.screenshot({ path: join(SHOT_DIR, 'saved.png') });

  await tokenStatus;
  const status = nextLoadResponse(page, isGet(/^\/api\/(page|tracker)-status$/), (response) => response.ok());
  const reread = nextLoadResponse(page, isGet(LIST));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await status;
  await reread;
  await expect(box(page).getByText('A token is saved.')).toBeVisible();
  await expect(line).toHaveCount(0);
  await page.context().close();
});

/** What the stubbed reads answer; a test changes it while the page runs. */
interface Answers {
  repair: 'sign_in' | 'token' | 'account';
  signedIn: boolean;
  jiraSignIn: 'available' | 'unavailable' | 'unknown';
  /** What a read with `fresh=1` says instead: "Try again" sends one, the reads of the box by themselves do not. */
  fresh?: 'available';
  account: Record<string, unknown>;
}
const ACCOUNT = {
  signedIn: false, githubLogin: null, manageUrl: null, plan: null, relayIncluded: null, lapsedAt: null, tokenRejected: false, relay: null, canSignIn: true, accountError: null,
  signIn: { state: 'idle', authorizeUrl: null, message: null },
};

async function stubbed(browser: Browser, answers: Answers): Promise<Page> {
  const page = await newPage(browser);
  await page.route('**/api/anywhere/integrations**', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: {
        directory: answers.signedIn ? { signedIn: true, state: 'online' } : { signedIn: false, state: 'off' }, environmentId: 'env',
        installs: answers.signedIn ? [] : null, installsError: answers.signedIn ? null : { code: 'offline', message: 'offline' }, requests: [],
        delegation: { linear: false }, jiraBindings: { defaultSite: null, sites: [] },
        jiraSignIn: (new URL(route.request().url()).searchParams.get('fresh') === '1' && answers.fresh) || answers.jiraSignIn,
      } })
    : route.fulfill({ json: { url: SIGN_IN, expiresAt: Date.now() + 900_000 } })));
  await page.route('**/api/account', (route) => route.fulfill({ json: answers.account }));
  await page.route('**/api/account/sign-in', (route) => {
    answers.account = { ...ACCOUNT, signIn: { state: 'pending', authorizeUrl: 'https://overdeck.example/authorize', message: null } };
    return route.fulfill({ json: { authorizeUrl: 'https://overdeck.example/authorize' } });
  });
  await pollStatusRoutes(page);
  await page.route('**/api/tracker-status', (route) => route.fulfill({ json: { primary: 'linear', configured: [{
    type: 'jira', name: 'Jira', hasKey: false, envVar: 'JIRA_API_TOKEN', isPrimary: false,
    jiraSites: [{ site: SITE, address: SITE, state: 'missing', message: 'This site has no Jira sign-in or API token', repair: answers.repair }],
  }] } }));
  await seedEmptySnapshot(page);
  // A fresh context has no WS credential on the isolated server; close it so the page never waits on it.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(dashboard.baseUrl, { waitUntil: 'domcontentloaded' });
  await expect(inLine(page, SITE)).toBeVisible({ timeout: 60_000 });
  return page;
}

test('offered: one press on Connect Jira in the line opens the sign-in', async ({ browser }) => {
  const page = await stubbed(browser, { repair: 'sign_in', signedIn: true, jiraSignIn: 'available', account: ACCOUNT });
  const popup = page.waitForEvent('popup');
  await inLine(page, SITE).getByRole('button', { name: 'Connect Jira' }).click();
  await (await popup).waitForURL(SIGN_IN);
  await expect(box(page)).toBeInViewport();
  await expect(box(page).getByRole('button', { name: 'Check connection' })).toBeVisible();
  expect(page.context().pages()).toHaveLength(2);
  await page.context().close();
});

test('no answer: Try again reads again', async ({ browser }) => {
  const answers: Answers = { repair: 'token', signedIn: true, jiraSignIn: 'unknown', account: ACCOUNT };
  const page = await stubbed(browser, answers);
  // The box asks once with `fresh=1` by itself while the answer is "unknown", and then says so.
  const check = nextResponse(page, (request) => isGet(LIST)(request) && new URL(request.url()).searchParams.get('fresh') === '1');
  await inLine(page, SITE).getByRole('button', { name: 'Add an API token' }).click();
  await check;
  await expect(box(page).getByText('overdeck.ai did not answer, so the Jira sign-in cannot start now.')).toBeVisible();
  await expect(box(page).getByLabel('Jira site')).toHaveValue(SITE);
  await page.screenshot({ path: join(SHOT_DIR, 'no-answer.png') });
  answers.fresh = 'available';
  await box(page).getByRole('button', { name: 'Try again' }).click();
  await expect(box(page).getByRole('button', { name: 'Connect Jira' })).toBeVisible();
  await page.context().close();
});

test('signed out: the account sign-in goes on to Atlassian by itself', async ({ browser }) => {
  const answers: Answers = { repair: 'account', signedIn: false, jiraSignIn: 'unknown', account: ACCOUNT };
  const page = await stubbed(browser, answers);
  const list = nextResponse(page, isGet(LIST));
  const account = nextResponse(page, isGet('/api/account'));
  await inLine(page, SITE).getByRole('button', { name: 'Sign in' }).click();
  await list;
  await account;
  const signIn = box(page).getByRole('button', { name: 'Sign in' });
  await expect(signIn).toBeFocused();
  await page.screenshot({ path: join(SHOT_DIR, 'signed-out.png') });
  const pending = nextResponse(page, isGet('/api/account'), async (response) => (
    (await response.json() as { signIn: { state: string } }).signIn.state === 'pending'));
  await signIn.click();
  await pending;
  await expect(box(page).getByRole('link', { name: 'Open overdeck.ai sign-in' })).toBeVisible();

  const install = nextResponse(page, isPost('/api/anywhere/integrations/install'));
  Object.assign(answers, { signedIn: true, jiraSignIn: 'available', account: { ...ACCOUNT, signedIn: true, signIn: { state: 'succeeded', authorizeUrl: null, message: null } } });
  await install;
  const next = box(page).getByRole('link', { name: 'Continue to Atlassian' });
  await expect(next).toBeFocused();
  await expect(next).toHaveAttribute('href', SIGN_IN);
  await page.screenshot({ path: join(SHOT_DIR, 'continue.png') });
  await page.context().close();
});
