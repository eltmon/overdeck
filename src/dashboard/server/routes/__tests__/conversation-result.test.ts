/** PAN-8319 WI-1: the result of a simple thing over its three routes, with the real guard and the real browser host. */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserId, ThingResult } from '@overdeck/contracts';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8319-routes-')));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'result-internal');

const host = vi.hoisted(() => ({
  headless: false, browsers: ['default-browser'] as string[], opened: [] as unknown[],
  transcript: null as string | null, turnEnded: true, alive: true, work: { isWorking: false, isKnown: true },
}));
vi.mock('../codex-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-auth.js')>()),
  isHeadlessAuthHost: () => host.headless,
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-reads.js')>()),
  resolveSessionFile: async () => host.transcript,
}));
vi.mock('../../services/conversation/activity-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/conversation/activity-summary.js')>()),
  summarizeConversationActivity: async () => ({ turnEnded: host.turnEnded }),
}));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-liveness.js')>()),
  conversationSessionAlive: async () => host.alive,
}));
vi.mock('../../../../lib/overdeck/conversation-working.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-working.js')>()),
  readConversationWork: async () => host.work,
}));

const { hostHarness, stopServerBrowser } = await import('../../../../lib/browser/__tests__/browser-host-fakes.js');
const { ServerBrowser } = await import('../../../../lib/browser/server-browser.js');
const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { markBeganInSimpleView } = await import('../../../../lib/overdeck/home-view.js');
const { PanOpen } = await import('../../services/open.js');
const pictures = await import('../../services/thing-pictures.js');
const { conversationResultRouteLayer } = await import('../conversation-result.js');

const opener = PanOpen.of({
  openInEditor: () => Effect.void,
  getAvailableEditors: () => Effect.succeed([]),
  getAvailableBrowsers: () => Effect.sync(() => host.browsers as BrowserId[]),
  openInBrowser: (input) => Effect.sync(() => { host.opened.push(input); }),
  getDefaultCwd: () => Effect.succeed(HOME),
});

const HERE = '127.0.0.1';
let from = HERE;
let harness: ReturnType<typeof hostHarness>;

async function send(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}) {
  const browser = await harness.host();
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'result-internal', ...headers },
  })).modify({ remoteAddress: Option.some(from) });
  return HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationResultRouteLayer),
    (app) => app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.provideService(PanOpen, opener),
      Effect.provideService(ServerBrowser, browser),
    ),
  )).pipe(Effect.provideService(PanOpen, opener), Effect.provideService(ServerBrowser, browser))));
}

async function call(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}) {
  const response = await send(method, path, headers);
  const text = await response.text();
  return { status: response.status, text, json: (text ? JSON.parse(text) : null) as ThingResult & { tabId?: string } };
}

const at = (name: string) => `/api/conversations/${name}/result`;
const get = (name = 'conv-game') => call('GET', at(name));
const tab = (name = 'conv-game') => call('POST', `${at(name)}/tab`);
const open = (name = 'conv-game', headers?: Record<string, string>) => call('POST', `${at(name)}/open`, headers);
const folder = join(HOME, 'Overdeck', 'A space game');

function conversation(name: string, cwd: string, options: { simple?: boolean; projectKey?: string } = {}): void {
  createConversation({ name, tmuxSession: name, cwd, harness: 'claude-code', ...(options.projectKey ? { projectKey: options.projectKey } : {}) });
  if (options.simple !== false) markBeganInSimpleView(name);
}

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'index.html'), '<!doctype html><title>Star Hopper</title>');
  _setManagedTraefikIdentityForTests({ addresses: new Set(), gateways: new Set() });
  const transcript = join(ROOT, 'session.jsonl');
  writeFileSync(transcript, '{}\n');
  Object.assign(host, {
    headless: false, browsers: ['default-browser'], opened: [],
    transcript, turnEnded: true, alive: true, work: { isWorking: false, isKnown: true },
  });
  from = HERE;
  harness = hostHarness();
  conversation('conv-game', folder);
});
afterEach(async () => {
  await stopServerBrowser();
  closeOverdeckDatabase();
});
afterAll(() => {
  _setManagedTraefikIdentityForTests(null);
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('GET /api/conversations/:name/result', () => {
  it('names the kind, the title, a version and the viewer, and no path', async () => {
    const { status, text, json } = await get();
    expect(status).toBe(200);
    expect(json).toEqual({
      name: 'A space game',
      kind: 'game',
      page: { title: 'Star Hopper', version: expect.any(String), changedAt: expect.any(String) },
      viewer: 'ready',
      here: true,
      opens: true,
      ended: true,
    });
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain('Jörg');
    expect(text).not.toContain('index.html');
  });

  it('answers 404 for a thing of the full view and for what is no thing of this computer', async () => {
    conversation('conv-full', join(HOME, 'Overdeck', 'Other'), { simple: false });
    conversation('conv-home', HOME);
    conversation('conv-project', folder, { projectKey: 'shop' });
    for (const name of ['conv-full', 'conv-home', 'conv-project', 'linked@other']) {
      expect((await get(name)).status, name).toBe(404);
      expect((await tab(name)).status, name).toBe(404);
      expect((await open(name)).status, name).toBe(404);
    }
    expect(host.opened).toEqual([]);
  });

  it('has no page for an index.html that is a link to another place', async () => {
    writeFileSync(join(ROOT, 'secret.html'), '<title>Secret</title>');
    rmSync(join(folder, 'index.html'));
    symlinkSync(join(ROOT, 'secret.html'), join(folder, 'index.html'));
    const { status, text, json } = await get();
    expect([status, json.page, json.opens]).toEqual([200, null, false]);
    expect(text).not.toContain('Secret');
    expect((await tab()).status).toBe(409);
    expect((await open()).status).toBe(409);
    expect(host.opened).toEqual([]);
  });

  it.each([
    ['the session is dead after a whole turn', { alive: false }, true],
    ['the transcript shows an open turn', { turnEnded: false }, false],
    ['the live session works', { work: { isWorking: true, isKnown: true } }, false],
    ['the work of the live session is not known', { work: { isWorking: false, isKnown: false } }, false],
    ['there is no transcript', { transcript: null }, false],
  ])('ended, when %s', async (_what, state, ended) => {
    Object.assign(host, state);
    expect((await get()).json.ended).toBe(ended);
  });
});

describe('GET /api/conversations/:name/result/picture', () => {
  const picture = (name = 'conv-game', headers?: Record<string, string>) => send('GET', `${at(name)}/picture?v=any`, headers);
  const store = (path: string) => vi.spyOn(pictures.sharedThingPictures(), 'stored').mockResolvedValue({ version: '1-1', path });
  afterEach(() => vi.restoreAllMocks());

  it('answers the stored JPEG, and 404 without one', async () => {
    expect((await picture()).status).toBe(404);
    const file = join(ROOT, 'picture.jpg');
    writeFileSync(file, 'the picture');
    const stored = store(file);
    const response = await picture();
    expect([response.status, response.headers.get('content-type'), response.headers.get('x-content-type-options'), response.headers.get('cache-control')])
      .toEqual([200, 'image/jpeg', 'nosniff', 'private, max-age=3600']);
    expect(await response.text()).toBe('the picture');
    expect(stored).toHaveBeenLastCalledWith(folder);
    rmSync(file);
    expect((await picture()).status).toBe(404);
  });

  it('answers 404 for what is no simple thing, and refuses a caller without a credential', async () => {
    const file = join(ROOT, 'picture.jpg');
    writeFileSync(file, 'the picture');
    store(file);
    conversation('conv-full', join(HOME, 'Overdeck', 'Other'), { simple: false });
    for (const name of ['conv-full', 'nobody', 'linked@other']) expect((await picture(name)).status, name).toBe(404);
    expect((await picture('conv-game', { [INTERNAL_TOKEN_HEADER]: '' })).status).toBe(401);
  });

  it('is asked for when a turn has ended and a page is there, and the answer does not wait for it', async () => {
    const want = vi.spyOn(pictures.sharedThingPictures(), 'want').mockReturnValue(new Promise(() => undefined));
    host.turnEnded = false;
    await get();
    expect(want).not.toHaveBeenCalled();
    host.turnEnded = true;
    const { json } = await get();
    expect(want).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ name: 'conv-game' }), json.page!.version);
    rmSync(join(folder, 'index.html'));
    await get();
    expect(want).toHaveBeenCalledOnce();
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe('POST /api/conversations/:name/result/tab', () => {
  it('answers the tab of the page', async () => {
    const { status, json } = await tab();
    expect([status, json]).toEqual([200, { tabId: expect.any(String) }]);
    expect((await tab()).json.tabId).toBe(json.tabId);
  });

  it('answers 409 and starts no download when the viewer is not there', async () => {
    const onEngineMissing = vi.fn();
    harness = hostHarness({
      engine: { access: async () => { throw new Error('ENOENT'); } },
      deps: { engineInstaller: { state: () => ({ _tag: 'Idle' }), refusal: onEngineMissing, onEngineMissing } as never },
    });
    expect((await get()).json.viewer).not.toBe('ready');
    expect((await tab()).status).toBe(409);
    expect(onEngineMissing).not.toHaveBeenCalled();
  });
});

describe('POST /api/conversations/:name/result/open', () => {
  it('opens exactly the page of the thing in the default browser', async () => {
    expect((await open()).status).toBe(204);
    expect(host.opened).toEqual([{ path: join(folder, 'index.html'), browser: 'default-browser' }]);
  });

  it.each([
    ['the caller is on another computer', () => { from = '192.168.1.20'; }, false],
    ['the computer has no screen', () => { host.headless = true; }, false],
    ['there is no browser', () => { host.browsers = ['firefox']; }, true],
  ])('opens nothing when %s', async (_what, arrange, here) => {
    arrange();
    const { json } = await get();
    expect([json.here, json.opens]).toEqual([here, false]);
    expect((await open()).status).toBe(409);
    expect(host.opened).toEqual([]);
  });

  it('refuses a page that was opened from a file', async () => {
    // Such a page has no token of Overdeck, and its origin is "null".
    expect((await open('conv-game', { origin: 'null', [INTERNAL_TOKEN_HEADER]: '' })).status).toBe(401);
    expect(host.opened).toEqual([]);
  });
});
