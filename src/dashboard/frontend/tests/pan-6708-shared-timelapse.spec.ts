// playwright-ci: exclude two isolated dashboards and Miniflare; run locally, like pan-4475-shared-viewer.spec.ts
/**
 * PAN-6708 WI-20 — a shared timelapse, end to end: a host dashboard shares a registered project's
 * timelapse through the real share Worker (Miniflare on workerd), a second dashboard joins it at
 * `/#/shared/<code>` in a second browser context, and the timelapse data arrives over a real
 * Chromium `RTCPeerConnection` and plays in the read-only player. `npm run build` first: the
 * fixture serves the built frontend and server from `dist`.
 *
 * Isolation: both dashboards are `startIsolatedDashboard` children with their own temp
 * `OVERDECK_HOME` and a fake `HOME`, never the operator's dashboard on 3011. The host's home
 * registers one project (`projects.yaml`) whose path is a temp git repository with 5 commits; the
 * host builds its timelapse for real. As in pan-4475, both `account.json` files and
 * `anywhere.directory_url` point at a dead loopback port, so no fixture token leaves the machine,
 * and `anywhere.share_url` is the Miniflare Worker. Chromium runs WebGL2 through SwiftShader.
 *
 * Screenshots of both pages land in `test-results/pan-6708/`.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const SERVICE_DIR = join(REPO_ROOT, 'services/share');

// miniflare and wrangler are devDependencies of the services/share workspace.
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../../services/share/node_modules/miniflare');
const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

const SHOT_DIR = 'test-results/pan-6708';
const FIRST_LOAD = '[data-component="first-load-screen"]';
const DESKTOP = { viewport: { width: 1280, height: 900 } } as const;
const BASE = 'https://share.test';
const DEAD_LOOPBACK = 'http://127.0.0.1:9';
const OWNER = { id: 1, login: 'owner' };
const VIEWER_A = { id: 100, login: 'alice' };
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const tokenFor = (githubId: number) => 'odd_' + githubId.toString(16).padStart(64, '0');

const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
const USERS = ${JSON.stringify(
  Object.fromEntries([OWNER, VIEWER_A].map((u) => [tokenFor(u.id), { githubId: u.id, githubLogin: u.login }])),
)};
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    const user = USERS[token];
    if (!user) return { ok: false, error: 'invalid_token' };
    return { ok: true, userId: 'u' + user.githubId, githubId: user.githubId, githubLogin: user.githubLogin, deviceId: 'd' + user.githubId };
  }
}
export default { fetch() { return new Response('account stub'); } };
`;

const PROJECT = { key: 'alpha', name: 'Alpha' };

let mf: Miniflare | undefined;
let shareUrl = '';
let host: IsolatedDashboard | undefined;
let viewer: IsolatedDashboard | undefined;

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);
test.use({ launchOptions: { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } });

/** A signed-in machine whose account and directory URLs point at a dead loopback port. */
function writeMachineFiles(home: string, user: { id: number; login: string }): void {
  writeFileSync(join(home, 'account.json'), JSON.stringify({
    v: 1,
    baseUrl: DEAD_LOOPBACK,
    accessToken: tokenFor(user.id),
    deviceId: `d${user.id}`,
    label: user.login,
    githubLogin: user.login,
    githubId: user.id,
    signedInAt: '2026-11-03T00:00:00.000Z',
  }), { mode: 0o600 });
  writeFileSync(join(home, 'config.yaml'), `anywhere:\n  share_url: ${shareUrl}\n  directory_url: ${DEAD_LOOPBACK}\n`);
}

/** A temp git repository with 5 commits, registered as project `alpha` in the host home. */
async function seedProject(home: string): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'pan-6708-repo-'));
  const git = (...args: string[]) =>
    execFileAsync('git', args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Ann',
        GIT_AUTHOR_EMAIL: 'ann@example.test',
        GIT_COMMITTER_NAME: 'Ann',
        GIT_COMMITTER_EMAIL: 'ann@example.test',
      },
    });
  await git('init', '-q', '-b', 'main');
  for (let i = 1; i <= 5; i++) {
    mkdirSync(join(repo, i % 2 === 0 ? 'src' : 'docs'), { recursive: true });
    writeFileSync(join(repo, i % 2 === 0 ? 'src' : 'docs', `file-${i}.${i % 2 === 0 ? 'ts' : 'md'}`), `content ${i}\n`);
    await git('add', '-A');
    const date = `2026-11-0${i}T12:00:00Z`;
    await execFileAsync('git', ['commit', '-q', '-m', `commit ${i}`], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Ann',
        GIT_AUTHOR_EMAIL: 'ann@example.test',
        GIT_COMMITTER_NAME: 'Ann',
        GIT_COMMITTER_EMAIL: 'ann@example.test',
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
  }
  writeFileSync(join(home, 'projects.yaml'), `projects:\n  ${PROJECT.key}:\n    name: ${PROJECT.name}\n    path: ${repo}\n`);
}

test.beforeAll(async () => {
  mkdirSync(SHOT_DIR, { recursive: true });
  const bundleDir = mkdtempSync(join(tmpdir(), 'pan-6708-mf-'));
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', bundleDir], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(bundleDir, 'index.js'), 'utf8');
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'overdeck-share',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
          env: {
            ROOMS: { type: 'durable-object', worker: 'overdeck-share', exportName: 'ShareRoom' },
            ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            PUBLIC_BASE_URL: { type: 'text', value: BASE },
          },
          exports: { ShareRoom: { type: 'durable-object', storage: 'sqlite' } },
        },
      },
      {
        config: {
          name: 'account-stub',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: ACCOUNT_STUB } } },
        },
      },
    ],
  });
  shareUrl = String(await mf.ready).replace(/\/$/, '');

  const hostHome = mkdtempSync(join(tmpdir(), 'pan-6708-host-'));
  const hostFakeHome = mkdtempSync(join(tmpdir(), 'pan-6708-host-fakehome-'));
  const viewerHome = mkdtempSync(join(tmpdir(), 'pan-6708-viewer-'));
  const viewerFakeHome = mkdtempSync(join(tmpdir(), 'pan-6708-viewer-fakehome-'));
  writeMachineFiles(hostHome, OWNER);
  writeMachineFiles(viewerHome, VIEWER_A);
  await seedProject(hostHome);
  [host, viewer] = await Promise.all([
    startIsolatedDashboard({ home: hostHome, env: { HOME: hostFakeHome } }),
    startIsolatedDashboard({ home: viewerHome, env: { HOME: viewerFakeHome } }),
  ]);
});

test.afterAll(async () => {
  await Promise.all([host?.stop(), viewer?.stop()]);
  host = undefined;
  viewer = undefined;
  await mf?.dispose();
  mf = undefined;
});

async function newContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ ...DESKTOP });
  await context.route('**/avatars.githubusercontent.com/**', (route) => route.fulfill({ contentType: 'image/png', body: ONE_PIXEL_PNG }));
  await context.addInitScript(() => {
    localStorage.setItem('overdeck.ui.theme', 'dark');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
  });
  return context;
}

test('a viewer joins a shared timelapse and sees the read-only player', async ({ browser }) => {
  const hostContext = await newContext(browser);
  const viewerContext = await newContext(browser);
  try {
    const hostPage = await hostContext.newPage();
    await hostPage.goto(`${host!.baseUrl}/command-deck/${PROJECT.name}`, { waitUntil: 'domcontentloaded' });
    await expect(hostPage.locator(FIRST_LOAD)).toHaveCount(0, { timeout: 60_000 });
    await hostPage.locator('#pan-recovery-overlay').evaluate((el) => el.remove()).catch(() => {});
    await hostPage.getByRole('button', { name: 'Open timelapse' }).click({ timeout: 60_000 });
    await expect(hostPage.locator('[data-testid="timelapse-host"] canvas.tl-canvas')).toBeVisible({ timeout: 120_000 });

    await hostPage.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = hostPage.getByRole('dialog', { name: 'Share timelapse' });
    await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
    const joinLink = dialog.getByLabel('Join link');
    await expect(joinLink).toHaveValue(/\/s\/[A-Z0-9]{8}$/, { timeout: 60_000 });
    const code = (await joinLink.inputValue()).split('/s/')[1] as string;

    const viewerPage = await viewerContext.newPage();
    await viewerPage.goto(`${viewer!.baseUrl}/#/shared/${code}`, { waitUntil: 'domcontentloaded' });
    await viewerPage.getByRole('button', { name: 'Join', exact: true }).click({ timeout: 60_000 });
    await expect(viewerPage.getByRole('heading', { name: 'Waiting for the host to let you in' })).toBeVisible({ timeout: 60_000 });

    const admit = dialog.getByRole('button', { name: 'Admit @alice', exact: true });
    await expect(admit).toBeEnabled({ timeout: 30_000 });
    await expect(dialog.getByRole('button', { name: 'Admit as contributor: @alice', exact: true })).toHaveCount(0);
    await admit.click();

    const shared = viewerPage.locator('[data-testid="shared-timelapse"]');
    await expect(shared.locator('canvas').first()).toBeVisible({ timeout: 120_000 });
    await expect(shared.getByLabel('Color by')).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: 'Terminal', exact: true })).toHaveCount(0);
    await expect(viewerPage.getByRole('textbox')).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: 'Send prompt' })).toHaveCount(0);

    await viewerPage.screenshot({ path: `${SHOT_DIR}/viewer.png` });
    await hostPage.screenshot({ path: `${SHOT_DIR}/host.png` });
  } finally {
    await hostContext.close();
    await viewerContext.close();
  }
});
