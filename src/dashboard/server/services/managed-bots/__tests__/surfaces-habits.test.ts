/** PAN-8200 WI-2: the defaults of the computer and of one bot, on a real database and through the routes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { MANAGED_BOT_HABITS, type ManagedBotHabitChoices } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8200-habits-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8200-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { managedBotHabitsOf } = await import('../../../../../lib/overdeck/managed-bot-habit-records.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotHabitsRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { habitsManagedBotSurfaces } = await import('../surfaces-habits.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const BROWSER: DashboardCredential = { kind: 'root-session' };
const CHOICES: ManagedBotHabitChoices = { steering: 'now', tracking: false, delegation: null };
const NONE: ManagedBotHabitChoices = { steering: null, tracking: null, delegation: null };
const change = (over: object = {}) => ({ bot: null, choices: CHOICES, revision: 0, operationId: 'operation-1', ...over });

const admission = admissionManagedBotAuthority({ now: () => 0, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const routes = HttpRouter.toHttpEffect(makeManagedBotHabitsRouteLayer(habitsManagedBotSurfaces(admission, () => 0)));

async function call(credential: DashboardCredential | null, { query = '', body }: { query?: string; body?: unknown } = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots/habits${query}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'x-overdeck-internal-token': 'pan-8200-test-token', 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(routes, (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

beforeEach(() => {
  const db = getOverdeckDatabase();
  for (const table of ['managed_bot_habits', 'managed_bots', 'managed_bot_projects', 'managed_bot_operations']) db.exec(`DROP TABLE IF EXISTS ${table}`);
  closeOverdeckDatabase();
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: 'seed-ops-bot', fingerprint: 'ops' }, 0);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

it('answers what Overdeck does before anybody chose', async () => {
  expect(await call(BROWSER)).toEqual({ status: 200, json: { choices: NONE, revision: 0, fallback: MANAGED_BOT_HABITS, habits: MANAGED_BOT_HABITS } });
});

it('takes the choice of the bot before that of the computer, and that before Overdeck', async () => {
  expect((await call(BROWSER, { body: change() })).status).toBe(200);
  const saved = await call(BROWSER, { body: change({ bot: OPS, choices: { ...NONE, tracking: true }, operationId: 'operation-2' }) });
  expect(saved.json).toMatchObject({ revision: 1, fallback: { steering: 'now', tracking: false, delegation: true }, habits: { steering: 'now', tracking: true, delegation: true } });
  expect((await call(BROWSER, { query: `?bot=${OPS}` })).json.habits).toEqual(saved.json.habits);
  expect(managedBotHabitsOf(OPS)).toEqual(saved.json.habits);
});

it('refuses a change made from an old revision, and answers a repeated one once', async () => {
  const first = await call(BROWSER, { body: change() });
  expect(await call(BROWSER, { body: change() })).toEqual({ status: 200, json: { ...first.json, replayed: true } });
  expect(await call(BROWSER, { body: change({ operationId: 'operation-2', choices: NONE }) })).toMatchObject({ status: 409, json: { code: 'stale-revision', revision: 1 } });
  expect(await call(BROWSER, { body: change({ choices: NONE }) })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
});

it('lets only the operator in person change one', async () => {
  const phone = { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['read:state', 'tell'] } as unknown as DashboardCredential;
  const member: DashboardCredential = { kind: 'member', tokenId: 't', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
  const agent = { kind: 'token', tokenId: 't', scopes: ['read:state', 'tell'], agentId: 'agent-x', agentKind: 'agent' } as unknown as DashboardCredential;
  for (const credential of [null, member, agent, phone, { kind: 'internal-token' } as DashboardCredential]) expect((await call(credential, { body: change() })).status).toBe(403);
  for (const credential of [null, member, agent]) expect((await call(credential)).status).toBe(403);
  expect((await call(phone)).status).toBe(200);
});

it.each([
  ['a word nobody knows', change({ choices: { ...CHOICES, steering: 'always' } }), 400],
  ['a choice too many', change({ choices: { ...CHOICES, approve: true } }), 400],
  ['a bot that is not there', change({ bot: `mb_${'f'.repeat(32)}` }), 404],
])('refuses %s', async (_what, body, status) => {
  expect((await call(BROWSER, { body })).status).toBe(status);
});
