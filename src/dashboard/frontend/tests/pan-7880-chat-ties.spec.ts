/**
 * PAN-7880 — connect a conversation to a chat space from its menu, see the bar above the composer, and
 * disconnect with one click; then the same tie from Settings. PAN-7990: send an answer again into a space.
 * PAN-8249: the messages that wait for their turn.
 *
 * Runs against an isolated dashboard (its own temp `OVERDECK_HOME`, never the operator's live one) with one
 * seeded conversation. The installations, their channels and the ties are answered here: nothing reaches
 * Slack, Google or overdeck.ai. Only the two `…/answers` routes are the real ones, run in this process over the
 * seeded transcript, with a fake in place of Google Chat. Pictures go to `test-results/pan-7880/` and are not committed.
 *
 * `npm run build` first: the fixture serves `dist`.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page, type Route } from '@playwright/test';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { createConversation } from '../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = join('test-results', 'pan-7880');
const NAME = 'pan-7880-chat-ties';
const TITLE = 'Design of the landing page';

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let dashboard: IsolatedDashboard;
let conversationId = 0;

function seedConversation(home: string): void {
  const saved = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  try {
    const sessionId = randomUUID();
    const projectDir = claudeProjectDir(home, claudeProjectsRoot(join(home, 'user-home')));
    mkdirSync(projectDir, { recursive: true });
    const row = (index: number, type: 'user' | 'assistant', text: string) => JSON.stringify({
      type, sessionId, cwd: home, uuid: `m${index}`, parentUuid: index === 0 ? null : `m${index - 1}`,
      timestamp: new Date(Date.now() - 60_000 * (2 - index)).toISOString(),
      message: { ...(type === 'assistant' ? { id: `msg_m${index}`, model: 'claude-opus-5-5', stop_reason: 'end_turn' } : {}), role: type, content: [{ type: 'text', text }] },
    });
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${row(0, 'user', 'Which color is the header?')}\n${row(1, 'assistant', 'The header is navy.')}\n`);
    createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, claudeSessionId: sessionId, harness: 'claude-code', title: TITLE, workspaceId: null });
  } finally {
    closeOverdeckDatabase();
    if (saved === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved;
  }
}

test.beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), 'pan-7880-home-'));
  seedConversation(home);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(home, 'user-home') } });
  conversationId = ((await (await fetch(`${dashboard.baseUrl}/api/conversations/${NAME}`)).json()) as { id: number }).id;
});
test.afterAll(async () => {
  await dashboard?.stop();
});

const install = (provider: string, workspaceId: string, workspaceName: string) => ({
  provider, workspaceId, workspaceName, environmentId: 'env-this', status: 'active', installedAt: Date.now() - 86_400_000,
  installer: { id: 'U0OLIVE', name: 'Olive' }, allowlist: [], target: { thisMachine: true, label: 'desk' },
});

const TEAM = { provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' } as const;

interface SpacePost {
  readonly to: { readonly place: string; readonly thread: string | null };
  readonly post: object;
}

/** The real answers routes over the dashboard's home. `posts` is what Google Chat got. */
async function answersBackend(home: string): Promise<{ tieId: string; posts: SpacePost[]; answer: (route: Route) => Promise<void>; close: () => Promise<void> }> {
  const saved = { OVERDECK_HOME: process.env.OVERDECK_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { OVERDECK_HOME: home, HOME: join(home, 'user-home') });
  const { _resetInternalTokenCacheForTests, getInternalToken, INTERNAL_TOKEN_HEADER } = await import('../../../lib/internal-token.js');
  _resetInternalTokenCacheForTests();
  // The dashboard wrote it into its home at boot.
  const token = getInternalToken()!;
  const { ChatTieRunner, setChatTies } = await import('../../server/services/chat-tie-runner.js');
  const { ChatTies, ChatTieStore } = await import('../../server/services/chat-ties.js');
  const { googleChatTiePort } = await import('../../server/services/google-chat-relay.js');
  const { chatTiesRouteLayer } = await import('../../server/routes/chat-ties.js');
  const posts: SpacePost[] = [];
  const ties = new ChatTies({ store: new ChatTieStore(() => join(home, 'pan-7990-ties.json')), installs: { get: async () => null }, files: { forget: async () => undefined }, queued: () => undefined, now: Date.now, newId: randomUUID });
  const runner = new ChatTieRunner({ ties, doors: {} as never, files: {} as never, fileDoors: {} as never, answerFiles: {} as never, status: {} as never, now: Date.now, log: () => undefined, holdAnswer: () => false, keepAnswer: () => false, keepPrepared: () => 'off', mayStartWork: () => false, forgetPlace: () => undefined, refused: () => undefined });
  const google = { isOnline: () => true, file: async () => null, deleteText: async () => undefined, post: async (_id: string, { space, thread }: { space: string; thread: string | null }, post: object) => void posts.push({ to: { place: space, thread }, post }) };
  runner.register('google-chat', { ...googleChatTiePort(google), enabled: async () => true });
  setChatTies(runner);
  const { tie } = await ties.connect({ ...TEAM, conversation: NAME });
  const running = new Set<Promise<Response>>();
  const serve = (url: string, method: string, body: string | null): Promise<Response> => {
    const request = HttpServerRequest.fromWeb(new Request(url, { method, headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: token }, ...(body === null ? {} : { body }) }));
    const response = Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(chatTiesRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))))
      .then(HttpServerResponse.toWeb);
    running.add(response);
    return response.finally(() => running.delete(response));
  };
  // The first read loads the whole conversations route into this process, which takes seconds on a CI runner:
  // it happens here, not while an assertion waits for the dialog (PAN-8006).
  const first = await serve(`${dashboard.baseUrl}/api/anywhere/chat-ties/${tie.id}/answers`, 'GET', null);
  expect(await first.json()).toMatchObject({ answers: [{ text: 'The header is navy.' }] });
  return {
    tieId: tie.id,
    posts,
    async answer(route) {
      const sent = route.request();
      const web = await serve(sent.url(), sent.method(), sent.postData());
      await route.fulfill({ status: web.status, contentType: 'application/json', body: await web.text() });
    },
    async close() {
      // A read that still runs would go on in the restored home and answer with an empty list.
      await Promise.allSettled(running);
      setChatTies(null);
      closeOverdeckDatabase();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/** The routes as far as the page can see them. */
class Backend {
  ties: Array<Record<string, unknown>> = [
    { id: 'tie-other', provider: 'slack', installationId: 'T0ACME', place: 'C0WEB', placeLabel: '#web', conversation: { name: 'other', id: 9001, title: 'Release notes' }, state: 'ok', waiting: 0 },
  ];
  readonly posts: unknown[] = [];

  async integrations(route: Route): Promise<void> {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/channels')) {
      return route.fulfill({ json: { channels: [{ id: 'C0DESIGN', name: 'design', isPrivate: false }, { id: 'C0WEB', name: 'web', isPrivate: false }], truncated: false, channelProjects: {}, projects: [{ key: 'site', name: 'Site' }] } });
    }
    if (pathname.endsWith('/spaces')) return route.fulfill({ json: { spaces: [{ id: 'AAAA', name: 'Team' }], truncated: false, spaceProjects: {}, projects: [] } });
    return route.fulfill({
      json: {
        directory: { signedIn: true, state: 'online' }, environmentId: 'env-this', installsError: null, requests: [],
        installs: [install('slack', 'T0ACME', 'Acme Chat'), install('google-chat', '1001', 'Olive')],
        delegation: { linear: false, slack: true, googleChat: true }, jiraSignIn: 'unavailable', jiraBindings: null,
      },
    });
  }

  async chatTies(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === 'POST') {
      const { replace: _replace, conversation: _name, ...place } = request.postDataJSON() as Record<string, unknown>;
      this.posts.push(request.postDataJSON());
      const tie = { ...place, id: `tie-${this.posts.length}`, conversation: { name: NAME, id: conversationId, title: TITLE }, state: 'ok', waiting: 0 };
      this.ties = [...this.ties.filter((other) => other['place'] !== place['place']), tie];
      return route.fulfill({ json: { tie } });
    }
    if (request.method() === 'DELETE') this.ties = this.ties.filter(({ id }) => !request.url().endsWith(String(id)));
    return route.fulfill({ json: { ties: this.ties } });
  }
}

async function open(browser: Browser, theme: 'light' | 'dark', path: string, backend: Backend): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  const { host } = new URL(dashboard.baseUrl);
  await context.route((url) => /^https?:$/.test(url.protocol) && url.host !== host, (route) => route.abort());
  await context.route('**/api/anywhere/integrations**', (route) => backend.integrations(route));
  await context.route('**/api/anywhere/chat-ties**', (route) => backend.chatTies(route));
  const page = await context.newPage();
  await page.goto(`${dashboard.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  return page;
}

for (const theme of ['light', 'dark'] as const) {
  test(`connects from the menu, shows the bar and disconnects, in the ${theme} theme`, async ({ browser }) => {
    const backend = new Backend();
    const page = await open(browser, theme, `/conv/${conversationId}`, backend);
    await expect(page.getByText('The header is navy.')).toBeVisible({ timeout: 60_000 });
    const bar = page.getByTestId('chat-tie-bar');
    await expect(bar).toHaveCount(0);

    await page.locator('[data-machine-state]').first().getByRole('button', { name: 'More conversation actions' }).click();
    await page.getByTestId('conversation-menu-chat-tie').click();
    const dialog = page.getByRole('dialog', { name: 'Connect to a chat space' });
    await expect(dialog.getByRole('radio')).toHaveCount(3);
    await expect(dialog.getByText('Connected to Release notes')).toBeVisible();
    await dialog.getByRole('radio', { name: /#web/ }).check();
    await expect(dialog.getByRole('button', { name: 'Connect here instead' })).toBeEnabled();
    await dialog.getByRole('radio', { name: /#design/ }).check();
    await expect(dialog.getByTestId('chat-tie-consequence')).toContainText('Everyone in the channel can read the answers.');
    await dialog.screenshot({ path: join(SHOT_DIR, `dialog-${theme}.png`) });
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Copy text' })).toBeVisible();
    await dialog.screenshot({ path: join(SHOT_DIR, `dialog-offer-${theme}.png`) });
    await dialog.getByRole('button', { name: 'Done' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(bar).toContainText('Connected to #design in Slack. Your messages that mention Overdeck come in. Those of other people wait in To approve.');
    expect(backend.posts).toEqual([{ provider: 'slack', installationId: 'T0ACME', place: 'C0DESIGN', placeLabel: '#design', conversation: NAME, replace: false }]);
    await page.screenshot({ path: join(SHOT_DIR, `bar-${theme}.png`) });

    await bar.getByRole('button', { name: 'Disconnect #design' }).click();
    await expect(bar).toHaveCount(0);
    expect(backend.ties).toHaveLength(1);
    await page.context().close();
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`lists the messages that wait, in the ${theme} theme`, async ({ browser }) => {
    const backend = new Backend();
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString();
    const queue = [{ at: ago(4), writer: 'Bob', words: 'why is CI red?' }, { at: ago(2), writer: 'Mia', words: '' }];
    backend.ties = [{ ...TEAM, id: 'tie-1', conversation: { name: NAME, id: conversationId, title: TITLE }, state: 'ok', waiting: 2, queue }];
    const page = await open(browser, theme, `/conv/${conversationId}`, backend);
    const bar = page.getByTestId('chat-tie-bar');
    const summary = bar.getByText('2 messages wait for their turn, the oldest for 4 min');
    await expect(summary).toBeVisible({ timeout: 60_000 });
    const rows = bar.getByRole('list', { name: 'Messages that wait' }).getByRole('listitem');
    await expect(rows).toHaveCount(0);
    await page.screenshot({ path: join(SHOT_DIR, `queue-closed-${theme}.png`) });
    await summary.click();
    await expect(rows).toHaveText(['Bob: "why is CI red?" · 4 min', 'Mia: a message without text · 2 min']);
    await page.screenshot({ path: join(SHOT_DIR, `queue-open-${theme}.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(rows.first()).toBeVisible();
    await page.screenshot({ path: join(SHOT_DIR, `queue-narrow-${theme}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.context().close();
  });
}

test('Settings shows the connected channel and ends it, and connects one from there', async ({ browser }) => {
  const backend = new Backend();
  const page = await open(browser, 'light', '/settings', backend);
  const row = page.locator('[data-install-id="T0ACME"]');
  await row.scrollIntoViewIfNeeded({ timeout: 60_000 });
  await row.getByRole('button', { name: 'Channel defaults' }).click();
  await expect(row.getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', '/conv/9001');
  await expect(row.getByRole('combobox', { name: 'Default project for #web' })).toBeDisabled();
  await row.screenshot({ path: join(SHOT_DIR, 'settings-light.png') });
  await row.getByRole('button', { name: 'Disconnect #web' }).click();
  await expect(row.getByRole('combobox', { name: 'Default project for #web' })).toBeEnabled();

  await row.getByRole('button', { name: 'Connect to a conversation… #design' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect to a chat space' });
  await dialog.getByRole('radio', { name: new RegExp(TITLE) }).check();
  await dialog.screenshot({ path: join(SHOT_DIR, 'settings-dialog-light.png') });
  await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Copy text' })).toBeVisible();
  await dialog.screenshot({ path: join(SHOT_DIR, 'settings-offer-light.png') });
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(row.getByRole('link', { name: TITLE })).toHaveAttribute('href', `/conv/${conversationId}`);
  await page.context().close();
});

test('sends an answer again into the space, from the bar', async ({ browser }) => {
  const real = await answersBackend(dashboard.home);
  try {
    for (const theme of ['light', 'dark'] as const) {
      const backend = new Backend();
      const conversation = { name: NAME, id: conversationId, title: TITLE };
      backend.ties = [{ ...TEAM, id: real.tieId, conversation, state: 'ok', waiting: 0 }];
      const page = await open(browser, theme, `/conv/${conversationId}`, backend);
      await page.route('**/api/anywhere/chat-ties/*/answers', (route) => real.answer(route));
      const bar = page.getByTestId('chat-tie-bar');
      await expect(bar).toContainText('Connected to Team in Google Chat.', { timeout: 60_000 });
      await page.screenshot({ path: join(SHOT_DIR, `resend-bar-${theme}.png`) });
      await bar.getByRole('button', { name: 'Send an answer again…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Send an answer again' });
      await expect(dialog.getByRole('listitem')).toHaveCount(1);
      await expect(dialog.getByRole('listitem')).toContainText('The header is navy.');
      await expect(dialog).toContainText('Everyone in Team can read it.');
      await page.screenshot({ path: join(SHOT_DIR, `resend-dialog-${theme}.png`), animations: 'disabled' });
      expect(real.posts).toEqual([]);
      await dialog.getByRole('button', { name: /^Send the answer of/ }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText('Sent to Team')).toBeVisible();
      // A space that was never mentioned in by anybody else gets the answer with how to answer (PAN-8019).
      const markdown = 'The header is navy.\n\nTo answer, type @ and choose Overdeck from the list.';
      expect(real.posts.splice(0)).toEqual([{ to: { place: 'AAAA', thread: null }, post: expect.objectContaining({ what: 'answer', markdown }) }]);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(bar.getByRole('button', { name: 'Disconnect Team' })).toBeVisible();
      await page.screenshot({ path: join(SHOT_DIR, `resend-bar-narrow-${theme}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.context().close();
    }
  } finally {
    await real.close();
  }
});
