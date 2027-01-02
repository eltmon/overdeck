/** PAN-8320 WI-1: the list of what was made, over its route, with the real store, the real folders and the real guard. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MadeThings } from '@overdeck/contracts';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8320-route-')));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'things-internal');

const host = vi.hoisted(() => ({
  headless: false, live: new Set<string>() as ReadonlySet<string> | null, ended: true, terminal: [] as string[], fails: '',
}));
vi.mock('../codex-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-auth.js')>()),
  isHeadlessAuthHost: () => host.headless,
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-reads.js')>()),
  resolveSessionFile: async ({ name }: { name: string }) => {
    if (name === host.fails) throw new Error('disk');
    return join(ROOT, 'session.jsonl');
  },
  conversationNeedsTerminal: async ({ name }: { name: string }, alive: boolean) => alive && host.terminal.includes(name),
}));
vi.mock('../../services/conversation/activity-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/conversation/activity-summary.js')>()),
  summarizeConversationActivity: async () => ({ turnEnded: host.ended }),
}));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-liveness.js')>()),
  listLiveConversationSessions: async () => host.live,
  conversationSessionAlive: async (session: string) => host.live?.has(session) ?? false,
}));
vi.mock('../../../../lib/overdeck/conversation-working.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-working.js')>()),
  readConversationWork: async () => ({ isWorking: false, isKnown: true }),
}));

const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, listConversations } = await import('../../../../lib/overdeck/conversations.js');
const { markBeganInSimpleView } = await import('../../../../lib/overdeck/home-view.js');
const { sharedThingPictures } = await import('../../services/thing-pictures.js');
const { ServerBrowser } = await import('../../../../lib/browser/server-browser.js');
const { madeThingsRouteLayer } = await import('../made-things.js');

/** Only handed on to the pictures, whose own tests have a browser. */
const BROWSER = {} as never;
const pictures = sharedThingPictures();
let want: ReturnType<typeof vi.spyOn<typeof pictures, 'want'>>;
let keep: ReturnType<typeof vi.spyOn<typeof pictures, 'keep'>>;

let from = '127.0.0.1';

async function get(headers: Record<string, string> = { [INTERNAL_TOKEN_HEADER]: 'things-internal' }) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/things', { headers })).modify({ remoteAddress: Option.some(from) });
  const response = HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(madeThingsRouteLayer),
    (app) => app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, BROWSER)),
  )).pipe(Effect.provideService(ServerBrowser, BROWSER))));
  const text = await response.text();
  return { status: response.status, text, cache: response.headers.get('cache-control'), json: JSON.parse(text) as MadeThings };
}

const at = (day: number) => `2026-12-0${day}T10:00:00.000Z`;
const folder = (name: string) => join(HOME, 'Overdeck', name);

/** A conversation of day `day`, and its folder with the page `html`, if it has one. */
function thing(name: string, title: string, day: number, options: { html?: string; gone?: boolean; simple?: boolean; waiting?: boolean } = {}): void {
  if (!options.gone) mkdirSync(folder(title), { recursive: true });
  if (options.html !== undefined) writeFileSync(join(folder(title), 'index.html'), options.html);
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: folder(title), harness: 'claude-code' });
  if (options.simple !== false) markBeganInSimpleView(name);
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ?, awaiting_start = ? WHERE name = ?')
    .run(Date.parse(at(day)), options.waiting ? 'waiting' : null, name);
}
const names = ({ json }: { json: MadeThings }) => json.things.map((made) => made.conversation);

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(ROOT, 'session.jsonl'), '{}\n');
  _setManagedTraefikIdentityForTests({ addresses: new Set(), gateways: new Set() });
  Object.assign(host, { headless: false, live: new Set(), ended: true, terminal: [], fails: '' });
  from = '127.0.0.1';
  want = vi.spyOn(pictures, 'want').mockResolvedValue();
  keep = vi.spyOn(pictures, 'keep');
});
afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
});
afterAll(() => {
  _setManagedTraefikIdentityForTests(null);
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('GET /api/things', () => {
  it('lists the newest first, with the title of the page or else the name of the folder, and no path', async () => {
    thing('game', 'A space game', 1, { html: '<!doctype html><title>Star Hopper</title>' });
    thing('page', 'A web page about my garden', 2);
    const { status, text, cache, json } = await get();
    expect([status, cache]).toEqual([200, 'no-store']);
    const rest = { working: false, needsTerminal: false, picture: null, pictureComes: false };
    expect(json).toEqual({
      here: true,
      things: [
        { conversation: 'page', name: 'A web page about my garden', kind: 'page', startedAt: at(2), hasPage: false, ...rest },
        { conversation: 'game', name: 'Star Hopper', kind: 'game', startedAt: at(1), hasPage: true, ...rest },
      ],
    });
    for (const part of [ROOT, 'Jörg', 'index.html', 'Overdeck']) expect(text).not.toContain(part);
  });

  it('gives one thing for two conversations of a folder: the newest opens, the oldest time counts', async () => {
    thing('game', 'A space game', 1);
    thing('game-2', 'A space game', 3);
    thing('page', 'A web page', 2);
    const { json } = await get();
    expect(json.things.map((made) => [made.conversation, made.startedAt])).toEqual([['page', at(2)], ['game-2', at(1)]]);
  });

  it('leaves out a folder that is gone, the full view and a message that waits; the conversation stays', async () => {
    thing('there', 'A game', 1);
    thing('gone', 'A lost game', 2, { gone: true });
    thing('full', 'From the full view', 3, { simple: false });
    thing('waits', 'A waiting game', 4, { waiting: true });
    expect(names(await get())).toEqual(['there']);
    expect(listConversations().map((conv) => conv.name)).toContain('gone');
  });

  it('works only while a live session is in a turn, not after a restart in the middle of one', async () => {
    thing('game', 'A space game', 1);
    host.ended = false;
    expect((await get()).json.things[0]!.working).toBe(false);
    Object.assign(host, { live: new Set(['conv-game']), terminal: ['game'] });
    expect((await get()).json.things[0]).toMatchObject({ working: true, needsTerminal: true });
  });

  it('keeps the others when one cannot be read', async () => {
    thing('one', 'One game', 1);
    thing('two', 'Two games', 2);
    Object.assign(host, { live: new Set(['conv-one', 'conv-two']), fails: 'two' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(names(await get())).toEqual(['one']);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('names the stored picture, and asks for one of the page as it is now', async () => {
    thing('game', 'A space game', 1, { html: '<title>Star Hopper</title>' });
    thing('words', 'Three names', 2);
    const stored = vi.spyOn(pictures, 'stored').mockResolvedValue({ version: 'old', path: '/nowhere' });
    const comes = vi.spyOn(pictures, 'comes').mockReturnValue(true);
    const game = async () => (await get()).json.things.find((made) => made.conversation === 'game')!;
    expect(await game()).toMatchObject({ picture: 'old', pictureComes: true });
    expect(want).toHaveBeenCalledExactlyOnceWith(BROWSER, expect.objectContaining({ name: 'game' }), expect.any(String));
    expect(keep).toHaveBeenLastCalledWith([folder('Three names'), folder('A space game')]);

    const version = want.mock.calls[0]![2];
    stored.mockResolvedValue({ version, path: '/nowhere' });
    expect(await game()).toMatchObject({ picture: version, pictureComes: false });
    expect(want).toHaveBeenCalledOnce();

    // While a change runs, the old picture stays and nothing is asked for.
    Object.assign(host, { live: new Set(['conv-game']), ended: false });
    stored.mockResolvedValue({ version: 'old', path: '/nowhere' });
    comes.mockReturnValue(false);
    expect(await game()).toMatchObject({ working: true, picture: 'old', pictureComes: false });
    expect(want).toHaveBeenCalledOnce();
  });

  it('says when the caller does not sit at this computer, and refuses one without a credential', async () => {
    from = '192.168.1.20';
    expect((await get()).json).toEqual({ things: [], here: false });
    expect((await get({})).status).toBe(401);
  });
});
