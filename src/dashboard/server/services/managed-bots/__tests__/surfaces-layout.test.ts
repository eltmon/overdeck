/** PAN-8200 WI-1: how the operator arranged the bots, on a real database and through the routes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_MANAGED_BOT_LAYOUT, type ManagedBotLayout, parseManagedBotLayout } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8200-layout-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8200-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotLayoutRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { layoutManagedBotSurfaces } = await import('../surfaces-layout.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const BROWSER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't-agent', scopes: ['admin', 'approve', 'tell', 'read:state'], agentId: 'agent-x', agentKind: 'agent' };
const LAPTOP: DashboardCredential = { kind: 'machine', tokenId: 't-laptop', environmentId: 'laptop', scopes: ['tell', 'read:state'], actor: 'operator', access: 'operator' };
const OPS = `bot:mb_${'a'.repeat(32)}` as const;
const DOCS = `bot:mb_${'b'.repeat(32)}` as const;

const admission = admissionManagedBotAuthority({ now: () => 0, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const routes = HttpRouter.toHttpEffect(makeManagedBotLayoutRouteLayer(layoutManagedBotSurfaces(admission, () => 0)));

async function call(credential: DashboardCredential | null, body?: unknown) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/managed-bots/layout', {
    method: body === undefined ? 'GET' : 'POST', headers: { 'x-overdeck-internal-token': 'pan-8200-test-token', 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(routes, (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const FOLDER = { id: 'folder-shipping', name: 'Shipping', icon: '🚀', isFolded: true };
const LAYOUT: ManagedBotLayout = {
  folders: [FOLDER],
  places: [{ key: `folder:${FOLDER.id}`, folder: null, icon: null }, { key: OPS, folder: FOLDER.id, icon: 'wrench' }, { key: DOCS, folder: null, icon: null }],
  pins: [OPS],
};

beforeEach(() => {
  getOverdeckDatabase().exec('DROP TABLE IF EXISTS managed_bot_layouts');
  closeOverdeckDatabase();
});
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('the layout of the bots', () => {
  it('is there again after a restart, in the saved order', async () => {
    expect((await call(BROWSER)).json).toEqual({ layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 0 });
    expect(await call(BROWSER, { layout: LAYOUT, revision: 0, operationId: 'operation-1' })).toMatchObject({ status: 200, json: { revision: 1, replayed: false } });
    closeOverdeckDatabase();
    expect((await call(BROWSER)).json).toEqual({ layout: LAYOUT, revision: 1 });
  });

  it('is the same on a paired phone of the operator', async () => {
    await call(BROWSER, { layout: LAYOUT, revision: 0, operationId: 'operation-1' });
    const phone = (scopes: Extract<DashboardCredential, { kind: 'phone' }>['scopes']): DashboardCredential => ({ kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'k1', scopes });
    expect((await call(phone(['read:state', 'tell']))).json).toMatchObject({ revision: 1 });
    expect((await call(phone(['read:state', 'tell']), { layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 1, operationId: 'operation-2' })).json).toMatchObject({ revision: 2 });
    expect((await call(BROWSER)).json).toEqual({ layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 2 });
    expect((await call(phone(['read:state']), { layout: LAYOUT, revision: 2, operationId: 'operation-3' })).status).toBe(403);
  });

  it('saves a repeated change once, and refuses one made from an older layout with the one there is', async () => {
    const change = { layout: LAYOUT, revision: 0, operationId: 'operation-1' };
    await call(BROWSER, change);
    expect(await call(BROWSER, change)).toMatchObject({ status: 200, json: { revision: 1, replayed: true } });
    expect(await call(BROWSER, { ...change, layout: EMPTY_MANAGED_BOT_LAYOUT })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
    expect(await call(BROWSER, { layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 0, operationId: 'operation-2' })).toMatchObject({ status: 409, json: { code: 'stale-revision', revision: 1, layout: LAYOUT } });
    expect((await call(BROWSER)).json).toEqual({ layout: LAYOUT, revision: 1 });
  });

  it('is for the operator only', async () => {
    for (const credential of [null, ADA, AGENT, LAPTOP]) {
      expect((await call(credential)).status).toBe(403);
      expect((await call(credential, { layout: LAYOUT, revision: 0, operationId: 'operation-1' })).status).toBe(403);
    }
    expect((await call(BROWSER)).json.revision).toBe(0);
  });

  it.each([
    ['a place in a folder that is not there', { ...LAYOUT, folders: [] }],
    ['a folder in a folder', { ...LAYOUT, places: [{ key: `folder:${FOLDER.id}`, folder: FOLDER.id, icon: null }] }],
    ['two places for one bot', { ...LAYOUT, places: [...LAYOUT.places, LAYOUT.places[1]] }],
    ['an address as an icon', { ...LAYOUT, folders: [{ ...FOLDER, icon: 'https://a.example/x.png' }] }],
    ['two emoji as an icon', { ...LAYOUT, folders: [{ ...FOLDER, icon: '🚀🚀' }] }],
    ['a name that reorders text', { ...LAYOUT, folders: [{ ...FOLDER, name: 'a\u202eb' }] }],
    ['a field that nobody knows', { ...LAYOUT, folders: [{ ...FOLDER, note: 'x' }] }],
  ])('refuses %s', async (_what, layout) => {
    expect(await call(BROWSER, { layout, revision: 0, operationId: 'operation-1' })).toMatchObject({ status: 400, json: { code: 'invalid-request' } });
  });

  it.each(['bot', '🚀', '👩‍💻', '🇳🇱', '1️⃣', '👍🏽', '❤️'])('takes %s as an icon', (icon) => {
    expect(parseManagedBotLayout({ folders: [{ ...FOLDER, icon }], places: [], pins: [] })).toMatchObject({ folders: [{ icon }] });
  });
});
