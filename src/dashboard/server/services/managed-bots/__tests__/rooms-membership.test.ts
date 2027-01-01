/** PAN-8198 WI-1: who shares a bot and for how long, through the served routes and on a real database. Credentials, sessions and the link are fakes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ManagedBotHostRequest } from '../chats-away.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8198-membership-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8198-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { confirmManagedBotBoundary, listLiveManagedBotGrants, managedBotAuthorityDatabase, revokeManagedBotGrant } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { markConversationEnded } = await import('../../../../../lib/overdeck/conversations.js');
const { makeManagedBotChatsRouteLayer, makeManagedBotMembershipRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { effectsManagedBotAuthority } = await import('../authority-effects.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../chats-resume.js');
const { membershipManagedBotRooms } = await import('../rooms-membership.js');
const { endManagedBotSharingWith } = await import('../rooms-unlink.js');
const { teamMemberFence } = await import('../../../team-member-fence.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const OPS = `mb_${'a'.repeat(32)}`;
const DOCS = `mb_${'b'.repeat(32)}`;
const RUNTIME = { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' } as const;

const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, BOB] = [member('ada'), member('bob')];
const machine = (actor: 'operator' | { agentId: string } = 'operator') =>
  ({ kind: 'machine', tokenId: 'm', environmentId: LAPTOP, scopes: ['tell', 'operate', 'read:state'], actor, access: 'operator' }) as DashboardCredential;
const teammate = (id: string) => ({ kind: 'member', id: `org/${id}`, label: id });
const LAPTOP_OPERATOR = { kind: 'machine', id: LAPTOP, label: 'Laptop' };

let now: number;
let launched: string[];
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const stopConversation = async (name: string) => { markConversationEnded(name); };
const effects = effectsManagedBotAuthority(admission);
const resume = resumeManagedBotChats(admission, effects, {
  ...defaultManagedBotResumeDeps(), now: () => now, selfId: async () => HERE, workingDirectory: async () => TEST_HOME, launchConversation: (name) => { launched.push(name); }, stopConversation,
});
const chats = bindingManagedBotChats(admission, {
  ...defaultManagedBotChatsDeps((chatId) => { resume.wake(chatId); void resume.pass(); }), now: () => now, selfId: async () => HERE, stopConversation,
});
let links: { environmentId: string; revokedAt: string | null }[];
const host = membershipManagedBotRooms(admission, chats, { now: () => now, selfId: async () => HERE, links: async () => links, toHost: async () => 'away' });
const layer = Layer.mergeAll(makeManagedBotChatsRouteLayer(chats, resume), makeManagedBotMembershipRouteLayer(host));

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { 'x-overdeck-internal-token': 'pan-8198-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const text = new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body);
  return { status: response.status, text, json: (response.headers['content-type'] === 'application/octet-stream' ? {} : JSON.parse(text)) as Record<string, any> };
}

const invite = (principal: unknown, fields: Record<string, unknown> = {}, bot = OPS) =>
  call(OWNER, 'POST', `/api/managed-bots/${bot}/invites`, { principal, role: 'member', projects: ['overdeck'], operationId: op(), ...fields });
const accept = (credential: DashboardCredential | null, code: string) => call(credential, 'POST', '/api/managed-bots/invites/accept', { code });
async function join_(credential: DashboardCredential, principal: unknown, fields: Record<string, unknown> = {}): Promise<void> {
  expect((await accept(credential, (await invite(principal, fields)).json['code'])).status).toBe(201);
}
const members = async (): Promise<Record<string, any>[]> => (await call(OWNER, 'GET', `/api/managed-bots/${OPS}/members`)).json['members'];
async function change(label: string, action: string, fields: Record<string, unknown> = {}) {
  const { id, revision } = (await members()).find((one) => one['label'] === label)!;
  return call(OWNER, 'POST', `/api/managed-bots/members/${id}/change`, { action, revision, operationId: op(), ...fields });
}
const start = (credential: DashboardCredential, text: string, fields: Record<string, unknown> = {}) => call(credential, 'POST', `/api/managed-bots/${OPS}/shared`, { text, operationId: op(), ...fields });
const work = (credential: DashboardCredential) => call(credential, 'GET', `/api/managed-bots/${OPS}/shared`);
const grants = () => listLiveManagedBotGrants(now).map(({ principal, rights }) => [principal.id, rights]);

/** What a subscriber was told so far, and whether the stream is over. */
async function listen(credential: DashboardCredential) {
  const stream = await host.subscribe(credential, OPS);
  const heard: string[] = [];
  let isOver = false;
  void (async () => {
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) heard.push(...new TextDecoder().decode(chunk).split('\n\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)).type));
    isOver = true;
  })();
  await eventually(() => expect(heard).toEqual(['changed']));
  return { heard, isOver: () => isOver };
}

beforeEach(() => {
  now = T0;
  launched = [];
  links = [{ environmentId: LAPTOP, revokedAt: null }];
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const [id, handle, projects] of [[OPS, 'ops', ['overdeck', 'site']], [DOCS, 'docs', ['site']]] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle, name: handle, purpose: 'The plans of Heron', avatar: 'bot', runtime: RUNTIME, projects, skills: [],
    }, { id: op(), fingerprint: handle }, T0);
  }
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('membership.ac1', () => {
  it('a member starts shared work, and everybody in the bot reads it', async () => {
    await join_(ADA, teammate('ada'));
    await join_(BOB, teammate('bob'), { role: 'viewer' });
    const started = await start(ADA, 'Check the build');
    expect(started.status).toBe(202);
    await eventually(() => expect(launched).toHaveLength(1));
    const { id } = started.json['chat'];
    for (const who of [ADA, BOB, OWNER]) {
      expect((await work(who)).json['work'].map((one: { id: string }) => one.id)).toEqual([id]);
      const read = await call(who, 'GET', `/api/managed-bots/shared/${id}`);
      expect(read.json['messages'].map(({ text, author }: Record<string, string>) => [author, text])).toEqual([['ada', 'Check the build']]);
    }
    // A viewer reads only.
    expect((await start(BOB, 'Deploy it')).status).toBe(403);
    expect((await call(BOB, 'POST', `/api/managed-bots/chats/${id}/messages`, { text: 'Deploy it', operationId: op() })).status).toBe(404);
  });

  it('a member reaches no Home, no private chat, no other bot and no list of access', async () => {
    await join_(ADA, teammate('ada'));
    await join_(BOB, teammate('bob'));
    const open = async (who: DashboardCredential, body: unknown): Promise<string> => (await call(who, 'POST', `/api/managed-bots/${OPS}/chats`, body)).json['chat'].id;
    const closedToAda = [await open(OWNER, { kind: 'home' }), await open(OWNER, { kind: 'side', thread: 'private', project: 'overdeck' }), await open(BOB, { kind: 'home' })];
    for (const chat of closedToAda) {
      for (const path of [`/api/managed-bots/chats/${chat}`, `/api/managed-bots/shared/${chat}`]) expect((await call(ADA, 'GET', path)).status).toBe(404);
    }
    expect((await work(ADA)).json['work']).toEqual([]);
    expect((await start(ADA, 'Look at the site', { project: 'site' })).json['code']).toBe('project-not-allowed');

    // All they learn about the computer is the name of this bot and its computer.
    const shared = await call(ADA, 'GET', '/api/managed-bots/shared');
    expect(shared.json['bots']).toEqual([{ id: OPS, hostId: HERE, hostLabel: 'Desk', name: 'ops', handle: 'ops', status: 'active', projects: ['overdeck'], role: 'member', rights: ['view', 'ask', 'answer', 'stop'] }]);
    expect((await call(ADA, 'GET', `/api/managed-bots/${DOCS}/shared`)).status).toBe(404);
    const list = await call(ADA, 'GET', `/api/managed-bots/${OPS}/members`);
    expect(list.json['invites']).toEqual([]);
    expect(list.text).not.toContain('org/');

    for (const [path, body] of [
      [`/api/managed-bots/${OPS}/invites`, { principal: teammate('eve'), role: 'member', operationId: op() }],
      [`/api/managed-bots/members/${list.json['members'][1].id}/change`, { action: 'role', role: 'viewer', revision: 1, operationId: op() }],
    ] as const) {
      // Also the CLI, whose token an agent can read.
      for (const who of [ADA, CLI, machine()]) expect((await call(who, 'POST', path, body)).status, path).toBe(403);
      expect(teamMemberFence(ADA as Parameters<typeof teamMemberFence>[0], 'POST', path)).toBe(true);
    }
    expect((await admission.identify({ via: 'credential', credential: ADA }))?.own).toBeNull();
    expect(admission.rightsAt((await admission.identify({ via: 'credential', credential: ADA }))!, OPS)).not.toContain('approve');
  });

  it('an invitation counts once, for its person, until it ends', async () => {
    const { json, text } = await invite(teammate('ada'));
    for (const other of [BOB, machine(), null]) expect((await accept(other, json['code'])).status).toBe(other === null ? 403 : 404);
    expect((await accept(ADA, `${LAPTOP}.${'0'.repeat(48)}`)).status).toBe(404);
    expect((await accept(ADA, json['code'])).status).toBe(201);
    expect(await accept(ADA, json['code'])).toMatchObject({ status: 409, json: { code: 'invite-used' } });
    await change('ada', 'revoke');
    expect((await accept(ADA, json['code'])).status).toBe(409);
    expect(grants()).toEqual([]);
    // The code itself is nowhere in the database.
    expect(text).toContain(json['code']);
    expect(JSON.stringify(managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_invites').all())).not.toContain(json['code'].split('.')[1]);

    const late = (await invite(teammate('ada'), { expiresInHours: 1 })).json['code'];
    now += 3_600_000;
    expect((await accept(ADA, late)).json['code']).toBe('invite-expired');

    const taken = (await invite(teammate('ada'))).json;
    expect((await call(OWNER, 'POST', `/api/managed-bots/invites/${taken['invite'].id}/withdraw`)).status).toBe(200);
    expect((await accept(ADA, taken['code'])).status).toBe(409);
  });

  it('gives a new code when the answer was lost, and only the last one counts', async () => {
    const request = { principal: teammate('ada'), role: 'member', projects: null, operationId: op() };
    const [first, second] = [await call(OWNER, 'POST', `/api/managed-bots/${OPS}/invites`, request), await call(OWNER, 'POST', `/api/managed-bots/${OPS}/invites`, request)];
    expect([first.status, second.status, first.json['invite'].id === second.json['invite'].id]).toEqual([201, 200, true]);
    expect((await call(OWNER, 'POST', `/api/managed-bots/${OPS}/invites`, { ...request, role: 'viewer' })).json['code']).toBe('operation-reused');
    expect((await accept(ADA, first.json['code'])).status).toBe(404);
    expect((await accept(ADA, second.json['code'])).status).toBe(201);
    expect((await invite(teammate('ada'))).json['code']).toBe('has-access');
  });

  it('refuses an invitation that is not for one known person, or that asks for more', async () => {
    for (const principal of [{ kind: 'chat', id: 'slack/T1/U1' }, { kind: 'member', id: '' }, { kind: 'operator', id: HERE }, 'ada']) expect((await invite(principal)).status).toBe(400);
    for (const fields of [{ role: 'owner' }, { projects: ['other'] }, { expiresInHours: 1000 }, { expiresInHours: 0.5 }, { operationId: 'x' }, { rights: ['approve'] }]) expect((await invite(teammate('ada'), fields)).status).toBe(400);
    links = [];
    expect((await invite(LAPTOP_OPERATOR)).json['code']).toBe('host-not-linked');
    expect(grants()).toEqual([]);
  });
});

describe('membership.ac2', () => {
  it('a revoke ends the stream and refuses messages, steps of the bot and downloads', async () => {
    await join_(ADA, teammate('ada'));
    await join_(BOB, teammate('bob'));
    const own = (await start(ADA, 'Check the build')).json['chat'].id;
    await eventually(() => expect(launched).toHaveLength(1));
    const session = { kind: 'token', tokenId: 'bot', scopes: [], agentKind: 'conversation', agentId: launched[0]! } as DashboardCredential;
    confirmManagedBotBoundary({ kind: 'conversation', id: launched[0]! });
    const note = () => effects.propose(session, { action: 'reply', resource: 'thread', args: { text: 'Half done' }, operationId: op() });
    expect((await note()).status).toBeLessThan(300);

    const others = (await start(BOB, 'Write the notes')).json['chat'].id;
    const file = (await call(BOB, 'POST', `/api/managed-bots/chats/${others}/files`, { name: 'a.txt', type: 'text/plain', contentBase64: Buffer.from('Heron').toString('base64') })).json['file'].id;
    await call(BOB, 'POST', `/api/managed-bots/chats/${others}/messages`, { text: 'Read this', files: [file], operationId: op() });
    expect((await call(ADA, 'GET', `/api/managed-bots/files/${file}`)).text).toBe('Heron');

    const [ada, bob] = [await listen(ADA), await listen(BOB)];
    expect((await change('ada', 'revoke')).json['member'].status).toBe('revoked');
    await eventually(() => expect(ada.isOver()).toBe(true));
    expect(ada.heard.at(-1)).toBe('ended');
    expect(bob.isOver()).toBe(false);

    expect((await start(ADA, 'One more')).status).toBe(404);
    for (const chat of [own, others]) expect((await call(ADA, 'POST', `/api/managed-bots/chats/${chat}/messages`, { text: 'One more', operationId: op() })).status).toBe(404);
    expect((await call(ADA, 'GET', `/api/managed-bots/files/${file}`)).status).toBe(404);
    expect((await call(ADA, 'GET', '/api/managed-bots/shared')).json['bots']).toEqual([]);
    expect(await host.subscribe(ADA, OPS)).toBeNull();
    expect(await note()).toMatchObject({ status: 409, body: { code: 'job-stopped' } });

    // Invited again, they read what starts from then on, and nothing of others from before.
    await join_(ADA, teammate('ada'));
    expect((await call(ADA, 'GET', `/api/managed-bots/shared/${others}`)).status).toBe(404);
    await change('bob', 'revoke');
    await eventually(() => expect(bob.isOver()).toBe(true));
  });

  it('a paused person gets nothing until they go on, and a change from an old look is refused', async () => {
    await join_(ADA, teammate('ada'));
    const ada = await listen(ADA);
    const before = (await members()).find((one) => one['label'] === 'ada')!;
    expect((await change('ada', 'pause')).json['member']).toMatchObject({ status: 'paused', rights: [] });
    await eventually(() => expect(ada.isOver()).toBe(true));
    expect((await start(ADA, 'Hello')).status).toBe(404);
    expect((await invite(teammate('ada'))).json['code']).toBe('has-access');
    expect(await call(OWNER, 'POST', `/api/managed-bots/members/${before['id']}/change`, { action: 'resume', revision: before['revision'], operationId: op() })).toMatchObject({ status: 409, json: { code: 'stale-revision', revision: 2 } });
    await change('ada', 'resume');
    expect((await start(ADA, 'Hello')).status).toBe(202);
    await change('ada', 'role', { role: 'viewer' });
    expect(grants()).toEqual([['org/ada', ['view']]]);
    expect((await start(ADA, 'Hello')).status).toBe(403);
  });

  it('a grant that the operator took away on the authority page ends the membership', async () => {
    await join_(ADA, teammate('ada'));
    revokeManagedBotGrant(listLiveManagedBotGrants(now)[0]!.id, now);
    expect((await work(ADA)).status).toBe(404);
    expect((await members()).map(({ label }) => label)).toEqual(['You']);
  });

  it('a linked computer that was away during the revoke gets nothing when it is back', async () => {
    let isAway = false;
    const toHost: ManagedBotHostRequest = async (_host, method, path, body) => {
      if (isAway) return 'away';
      const { status, json } = await call(machine(), method, path, body);
      return { status, json };
    };
    const laptopAdmission = admissionManagedBotAuthority({ now: () => now, selfId: async () => LAPTOP, jobOfSession: () => null, messageOrigin: () => null });
    const laptop = membershipManagedBotRooms(laptopAdmission, chats, { now: () => now, selfId: async () => LAPTOP, links: async () => [{ environmentId: HERE, revokedAt: null }], toHost });
    // Both computers share the database of this test, so only what the other one answered counts.
    const seen = async () => ((await laptop.listShared(OWNER)).body as { bots: Record<string, unknown>[] }).bots.filter((bot) => bot['hostId'] === HERE);
    const query = new URLSearchParams({ host: HERE });

    const { code } = (await invite(LAPTOP_OPERATOR)).json;
    expect((await laptop.accept(ADA, { code })).status).toBe(404);
    expect((await laptop.accept(OWNER, { code })).status).toBe(201);
    expect((await accept(machine({ agentId: 'agent-1' }), code)).status).toBe(404);
    expect(await seen()).toMatchObject([{ id: OPS, role: 'member' }]);
    const sent = await laptop.start(OWNER, OPS, { text: 'Check the build', operationId: op(), host: HERE });
    expect(sent.status).toBe(202);
    const chat = (sent.body as { chat: { id: string } }).chat.id;
    expect((await laptop.read(OWNER, chat, query)).status).toBe(200);

    isAway = true;
    await change('Laptop', 'revoke');
    expect(await seen()).toMatchObject([{ id: OPS, away: true, rights: [] }]);
    expect((await laptop.start(OWNER, OPS, { text: 'One more', operationId: op(), host: HERE })).status).toBe(503);

    isAway = false;
    expect(await seen()).toEqual([]);
    expect((await laptop.start(OWNER, OPS, { text: 'One more', operationId: op(), host: HERE })).status).toBe(404);
    expect((await laptop.read(OWNER, chat, query)).status).toBe(404);
    expect((await laptop.work(OWNER, OPS, query)).status).toBe(404);
    isAway = true;
    expect(await seen()).toEqual([]);
  });

  it('unlinking a computer ends its access and its stream, and linking it again brings nothing back', async () => {
    await join_(machine(), LAPTOP_OPERATOR);
    const stream = await listen(machine());
    expect(endManagedBotSharingWith(LAPTOP, now)).toEqual([OPS]);
    await eventually(() => expect(stream.isOver()).toBe(true));
    expect((await work(machine())).status).toBe(404);
    const { code } = (await invite(LAPTOP_OPERATOR)).json;
    endManagedBotSharingWith(LAPTOP, now);
    expect((await accept(machine(), code)).status).toBe(409);
    expect(grants()).toEqual([]);
  });
});
