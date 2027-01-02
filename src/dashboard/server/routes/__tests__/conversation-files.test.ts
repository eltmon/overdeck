/** PAN-8318 WI-3: the list of a thing's files and the opening of its folder, with the real guard. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EditorId, ThingFiles } from '@overdeck/contracts';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8318-files-'));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'files-internal');

const host = vi.hoisted(() => ({ headless: false, editors: ['file-manager'] as string[], opened: [] as unknown[] }));
vi.mock('../codex-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-auth.js')>()),
  isHeadlessAuthHost: () => host.headless,
}));

const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { PanOpen } = await import('../../services/open.js');
const { conversationFilesRouteLayer } = await import('../conversation-files.js');

const opener = PanOpen.of({
  openInEditor: (input) => Effect.sync(() => { host.opened.push(input); }),
  getAvailableEditors: () => Effect.sync(() => host.editors as EditorId[]),
  getAvailableBrowsers: () => Effect.succeed([]),
  openInBrowser: () => Effect.void,
  getDefaultCwd: () => Effect.succeed(HOME),
});

const HERE = '127.0.0.1';
const ELSEWHERE = '192.168.1.20';
let from = HERE;

async function call(method: 'GET' | 'POST', path: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'files-internal' },
  })).modify({ remoteAddress: Option.some(from) });
  const response = HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationFilesRouteLayer),
    (app) => app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(PanOpen, opener)),
  )).pipe(Effect.provideService(PanOpen, opener))));
  const text = await response.text();
  return { status: response.status, text, json: (text ? JSON.parse(text) : null) as ThingFiles };
}

const list = (name = 'game') => call('GET', `/api/conversations/${name}/files`);
const open = (name = 'game') => call('POST', `/api/conversations/${name}/files/open`);
const folder = join(HOME, 'Overdeck', 'Space game');

function conversation(name: string, cwd: string, projectKey?: string): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, harness: 'claude-code', ...(projectKey ? { projectKey } : {}) });
}
const put = (name: string) => writeFileSync(join(folder, name), name);

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  _setManagedTraefikIdentityForTests({ addresses: new Set(), gateways: new Set() });
  Object.assign(host, { headless: false, editors: ['file-manager'], opened: [] });
  from = HERE;
  conversation('game', folder);
});
afterEach(() => closeOverdeckDatabase());
afterAll(() => {
  _setManagedTraefikIdentityForTests(null);
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('GET /api/conversations/:name/files', () => {
  it('lists the top level, files first, without dot files and without a path', async () => {
    mkdirSync(join(folder, 'Pictures'));
    writeFileSync(join(folder, 'Pictures', 'Picture 1.png'), 'x');
    for (const name of ['level 10.txt', 'level 2.txt', 'index.html', '.env']) put(name);
    mkdirSync(join(folder, '.git'));

    const { status, text, json } = await list();

    expect(status).toBe(200);
    expect(json).toEqual({
      place: ['Overdeck', 'Space game'],
      state: 'there',
      files: [
        { name: 'index.html', folder: false },
        { name: 'level 2.txt', folder: false },
        { name: 'level 10.txt', folder: false },
        { name: 'Pictures', folder: true },
      ],
      more: 0,
      here: true,
      opens: true,
    });
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain('Jörg');
  });

  it('gives at most 200 names and the number of the rest', async () => {
    for (let index = 0; index < 212; index++) put(`file ${index}`);
    const { json } = await list();
    expect([json.files.length, json.more]).toEqual([200, 12]);
  });

  it('says that a folder is gone', async () => {
    rmSync(folder, { recursive: true });
    const { status, json } = await list();
    expect(status).toBe(200);
    expect([json.state, json.files]).toEqual(['gone', []]);
    expect((await open()).status).toBe(409);
    expect(host.opened).toEqual([]);
  });

  it('follows no link that stands where the folder was', async () => {
    mkdirSync(join(ROOT, 'private'));
    writeFileSync(join(ROOT, 'private', 'secret.txt'), 'x');
    rmSync(folder, { recursive: true });
    symlinkSync(join(ROOT, 'private'), folder);

    const { text, json } = await list();

    expect([json.state, json.files]).toEqual(['gone', []]);
    expect(text).not.toContain('secret');
    expect((await open()).status).toBe(409);
    expect(host.opened).toEqual([]);
  });

  it('answers 404 for a conversation that is no thing, and opens nothing', async () => {
    mkdirSync(join(HOME, 'shop'));
    conversation('home', HOME);
    conversation('project', folder, 'shop');
    conversation('elsewhere', join(ROOT, 'other', 'Overdeck', 'x'));

    for (const name of ['home', 'project', 'elsewhere', 'unknown']) {
      expect((await list(name)).status, name).toBe(404);
      expect((await open(name)).status, name).toBe(404);
    }
    expect(host.opened).toEqual([]);
  });
});

describe('POST /api/conversations/:name/files/open', () => {
  it('opens exactly the folder of the row in the file manager', async () => {
    const { status } = await open();
    expect(status).toBe(204);
    expect(host.opened).toEqual([{ cwd: folder, editor: 'file-manager' }]);
  });

  it.each([
    ['the caller is on another computer', () => { from = ELSEWHERE; }, false],
    ['the computer has no screen', () => { host.headless = true; }, false],
    ['there is no file manager', () => { host.editors = ['vscode']; }, true],
  ])('opens nothing when %s', async (_what, arrange, here) => {
    arrange();
    const { json } = await list();
    expect([json.here, json.opens]).toEqual([here, false]);
    expect((await open()).status).toBe(409);
    expect(host.opened).toEqual([]);
  });
});
