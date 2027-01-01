/** PAN-8198 WI-3: rooms over two computers (`rooms-two-computers.ts`). */
import { describe, expect, it } from 'vitest';

import type { ManagedBotRoomView } from '@overdeck/contracts';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import { ADA, answer, bots, desk, DOCS, IDS, laptop, later, look, machine, makeRoom, on, op, OPS, OWNER, people, post, ref, settle, T0, world } from './rooms-two-computers.js';

const { moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { listManagedBotHandoffs } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { endManagedBotRoomMembersOf } = await import('../../../../../lib/overdeck/managed-bot-room-records.js');

describe('room.ac1: whom a post is for', () => {
  it('keeps nothing when a name fits two bots, and asks only the one with the whole address', async () => {
    const room = await makeRoom();
    expect(room.members.map(({ address }) => address)).toEqual(['operator/desk', 'ops/desk', 'ops/laptop', 'docs/desk', 'ada/team', 'operator/laptop']);
    const unclear = await post(room.id, '@ops look at the build');
    expect(unclear).toMatchObject({ status: 409, code: 'ambiguous-name', names: [{ name: 'ops', members: [{ address: 'ops/desk' }, { address: 'ops/laptop' }] }] });
    expect((await look(room.id)).posts).toEqual([]);

    const { post: sent } = await post(room.id, '@ops/laptop look at the build');
    await later(0);
    const [shown] = (await look(room.id)).posts;
    expect(shown!.runs.map(({ name, computer: where, status }) => [name, where, status])).toEqual([['Ops', 'laptop', 'acknowledged']]);
    expect(await on('desk', () => listManagedBotHandoffs({ botId: OPS }))).toEqual([]);
    await answer('laptop', sent.id, 'ops', 'It is green. @docs @ops/desk write that down.');
    await later();
    expect((await look(room.id)).posts[0]!.runs).toMatchObject([{ status: 'answered', reply: 'It is green. @docs @ops/desk write that down.' }]);
    // What a bot answers names nobody, and a word that is nobody's name asks nobody.
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);
    expect(await post(room.id, 'Hello @everyone, mail me at a@docs.example')).toMatchObject({ status: 201, unknown: ['everyone'], post: { runs: [] } });
  });

  it('does not ask a bot or for a person that was taken out before the time of a post', async () => {
    let room = await makeRoom();
    const at = new Date(world.now + 3_600_000).toISOString();
    await post(room.id, '@docs @ops/laptop write the summary', { at });
    const { post: ofAda } = await post(room.id, '@docs for me', { at }, ADA);
    expect((await look(room.id)).posts.map(({ state }) => state)).toEqual(['scheduled']);
    await later(60_000);
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);

    for (const address of ['docs/desk', 'ada/team']) {
      const { id } = room.members.find((member) => member.address === address)!;
      const changed = await desk.rooms.change(OWNER, room.id, { action: 'remove', member: id, revision: room.revision, operationId: op() });
      expect(changed.status).toBe(200);
      room = (changed.body as { room: ManagedBotRoomView }).room;
    }
    // Somebody who comes back is not who the post was for.
    await desk.rooms.change(OWNER, room.id, { action: 'add', member: { bot: ref('desk', DOCS) }, revision: room.revision, operationId: op() });
    await later(3_600_000);
    const posts = (await look(room.id)).posts;
    expect(posts[0]!.runs.map(({ name, status, code }) => [name, status, code])).toEqual([['Docs', 'refused', 'not-in-room'], ['Ops', 'acknowledged', null]]);
    expect(posts.find(({ id }) => id === ofAda.id)).toBeUndefined();
    expect(await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).toEqual([]);
    expect((await desk.rooms.read(ADA, room.id, new URLSearchParams())).status).toBe(404);
  });

  it('asks for the grant of the person at each bot, and a viewer asks nobody', async () => {
    let room = await makeRoom();
    await post(room.id, '@docs @ops/desk hello', {}, ADA);
    await later(0);
    expect((await look(room.id, ADA)).posts[0]!.runs.map(({ name, status }) => [name, status])).toEqual([['Docs', 'acknowledged'], ['Ops', 'refused']]);
    const { id } = room.members.find(({ name }) => name === 'ada')!;
    room = ((await desk.rooms.change(OWNER, room.id, { action: 'role', member: id, role: 'viewer', revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;
    expect((await post(room.id, '@docs again', {}, ADA)).status).toBe(403);
    await later();
    await later();
    expect((await look(room.id)).posts[0]!.runs[0]).toMatchObject({ status: 'cancelled' });
    // Only the operator in person says who is in, and nobody takes the operator out.
    for (const who of [ADA, machine('laptop')]) expect((await desk.rooms.change(who, room.id, { action: 'close', revision: room.revision, operationId: op() })).status).toBe(403);
    expect((await desk.rooms.change(OWNER, room.id, { action: 'remove', member: room.members[0]!.id, revision: room.revision, operationId: op() })).status).toBe(404);
  });
});

describe('room.ac2: a later post is posted when it goes out', () => {
  const withAda = async (room: ManagedBotRoomView) =>
    ((await desk.rooms.change(OWNER, room.id, { action: 'add', member: people[0], revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;

  it('is read, with its answer, by who came in after it was written', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, 'Before Ada');
    const { post: planned } = await post(room.id, '@docs the nightly summary', { at: new Date(world.now + 3_600_000).toISOString() });
    await withAda(room);
    expect((await look(room.id, ADA)).posts).toEqual([]);
    await later(3_601_000);
    await later(0);
    await answer('desk', planned.id, 'docs', 'All is well.');
    await later();
    const seen = await look(room.id, ADA);
    expect(seen.posts).toMatchObject([{ id: planned.id, state: 'posted', runs: [{ status: 'answered', reply: 'All is well.' }] }]);
    expect([seen.lastPostAt, seen.posts[0]!.at]).toEqual([new Date(T0 + 3_601_000).toISOString(), new Date(T0 + 3_601_000).toISOString()]);
    // What comes next stands after it.
    const { post: next } = await post(room.id, 'Thanks');
    expect((await look(room.id)).posts.map(({ id }) => id)).toEqual([first.id, planned.id, next.id]);
  });

  it('is the newest of more than one page, and its bot reads what the thread said until then', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, 'Heron');
    const { post: planned } = await post(room.id, '@docs sum it up', { parent: first.id, at: new Date(world.now + 3_600_000).toISOString() });
    for (let i = 1; i <= 101; i++) await post(room.id, `Number ${i}.`, { parent: first.id });
    await later(3_601_000);
    await later(0);
    const newest = await look(room.id);
    expect([newest.hasMore, newest.posts.length, newest.posts.at(-1)!.id]).toEqual([true, 100, planned.id]);
    const read = await answer('desk', planned.id, 'docs', 'Done.');
    expect(read).toContain('Number 1.');
    expect(read).toContain('Number 101.');
  });
});

it('finds a request again that was kept before the server went down, and can stop it', async () => {
  const room = await makeRoom();
  const { post: sent } = await post(room.id, '@docs look');
  const actor = { kind: 'operator', id: IDS.desk, label: 'The operator' } as const;
  const [run] = (await look(room.id)).posts[0]!.runs;
  // The thread said something else then, so the text is not the same.
  const kept = await desk.handoffs.askFromRoom({ to: ref('desk', DOCS), kind: 'question', text: () => 'Earlier text', files: [], projectKey: null, actor, roomId: room.id, postId: sent.id, operationId: run!.id });
  expect(kept.ok).toBe(true);
  await later(0);
  expect((await look(room.id)).open).toMatchObject([{ id: run!.id, state: 'waiting' }]);
  await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() });
  await later();
  await later();
  expect((await look(room.id)).posts[0]!.runs).toMatchObject([{ status: 'cancelled', cancel: 'confirmed' }]);
  expect((await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).map(({ status }) => status)).toEqual(['cancelled', 'cancelled']);
});

describe('room.ac2: stops and threads', () => {
  it('shows remote work as open until its computer has confirmed the stop', async () => {
    const room = await makeRoom();
    await post(room.id, '@ops/laptop @docs look');
    await later(0);
    world.isOnline = false;
    const stop = await desk.rooms.stopWork(OWNER, room.id, { what: 'waiting' });
    expect(stop.body).toMatchObject({ stopped: 2 });
    await settle();
    await later(1_000);
    expect((await look(room.id)).open).toMatchObject([{ name: 'Ops', computer: 'laptop', isRemote: true, isStopping: true }]);
    expect((await look(room.id)).posts[0]!.runs.map(({ name, status, cancel }) => [name, status, cancel])).toEqual([['Ops', 'unknown', 'asked'], ['Docs', 'cancelled', 'confirmed']]);
    // Ada sees the same, without a way to stop what is not hers.
    expect((await look(room.id, ADA)).open).toMatchObject([{ isStopping: true, mayStop: false }]);
    world.isOnline = true;
    await later();
    const after = await look(room.id);
    expect([after.open, after.posts[0]!.runs[0]!.status, after.posts[0]!.runs[0]!.cancel]).toEqual([[], 'cancelled', 'confirmed']);
  });

  it('stops what runs only when it is asked for that', async () => {
    const room = await makeRoom();
    const { post: first } = await post(room.id, '@docs look');
    await later(0);
    const { messageId } = (await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).find((handoff) => handoff.messageId !== null)!;
    await on('desk', () => { moveManagedBotChatMessage(messageId!, ['waiting'], 'running', null); });
    await later();
    await later();
    expect((await desk.rooms.stopWork(OWNER, room.id, { what: 'waiting' })).body).toMatchObject({ stopped: 0, room: { open: [{ state: 'running' }] } });
    expect((await desk.rooms.stopWork(ADA, room.id, { what: 'running', post: first.id })).status).toBe(403);
    expect((await desk.rooms.stopWork(OWNER, room.id, { what: 'running' })).body).toMatchObject({ stopped: 1 });
    await settle();
    await later();
    expect((await look(room.id)).posts[0]!.runs[0]).toMatchObject({ status: 'cancelled', cancel: 'confirmed' });
  });

  it('gives everybody the same thread, a bot what came before in it, and keeps a direct post between two', async () => {
    const room = await makeRoom();
    const { post: first } = await post(room.id, '@docs Where is Heron?');
    await later(0);
    await answer('desk', first.id, 'docs', 'In the docs.');
    await later();
    const { post: second } = await post(room.id, 'Good', { parent: first.id }, ADA);
    const { post: third } = await post(room.id, '@ops/laptop check that', { parent: second.id });
    const { post: direct } = await post(room.id, '@docs only between us', { parent: first.id, direct: true }, ADA);
    await later(0);
    const threads = ({ posts }: ManagedBotRoomView) => posts.map(({ id, thread }) => [id, thread]);
    expect(threads(await look(room.id))).toEqual([[first.id, null], [second.id, first.id], [third.id, first.id]]);
    expect(threads(await look(room.id, ADA))).toEqual([[first.id, null], [second.id, first.id], [third.id, first.id], [direct.id, first.id]]);

    const read = await answer('laptop', third.id, 'ops', 'It is.');
    expect(read).toContain('ada: Good');
    expect(read).toContain('Docs answered: In the docs.');
    expect(read).not.toContain('only between us');
    // An answer to a direct post stays direct, and nobody else can answer it.
    expect(await post(room.id, 'loud', { parent: direct.id }, ADA)).toMatchObject({ status: 409, code: 'direct-thread' });
    expect(await post(room.id, 'me too', { parent: direct.id, direct: true })).toMatchObject({ status: 404, code: 'unknown-post' });
    // The operator can stop it all the same, without reading it.
    expect((await look(room.id)).open.filter(({ name }) => name === 'Docs')).toHaveLength(1);
  });

  it('does not tell others which step waits for a yes', async () => {
    const room = await makeRoom();
    const { post: sent } = await post(room.id, '@docs deploy');
    await later(0);
    const { messageId } = (await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).find((handoff) => handoff.messageId !== null)!;
    await on('desk', () => { moveManagedBotChatMessage(messageId!, ['waiting'], 'waiting', 'needs-you'); });
    await later();
    await later();
    const codeFor = async (who: DashboardCredential) => (await look(room.id, who)).posts.find(({ id }) => id === sent.id)!.runs[0]!.code;
    expect([await codeFor(OWNER), await codeFor(ADA)]).toEqual(['needs-you', null]);
  });
});

it('a person of a linked computer reads and writes through it, from when they came', async () => {
  let room = await makeRoom(bots);
  const { post: before } = await post(room.id, 'Before you came');
  room = ((await desk.rooms.change(OWNER, room.id, { action: 'add', member: people[1], revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;
  await on('laptop', async () => {
    expect((await laptop.rooms.list(OWNER)).body).toMatchObject({ rooms: [{ id: room.id, hostId: IDS.desk, hostLabel: 'desk', role: 'member' }], unreachable: [] });
    const host = IDS.desk;
    expect((await laptop.rooms.post(OWNER, room.id, { text: '@ops/laptop hello', operationId: op(), host })).status).toBe(201);
    const { room: seen } = (await laptop.rooms.read(OWNER, room.id, new URLSearchParams({ host }))).body as { room: ManagedBotRoomView };
    expect(seen.posts.map(({ text, mine, author }) => [text, mine, author])).toEqual([['@ops/laptop hello', true, 'The operator of laptop']]);
    expect((await laptop.rooms.post(OWNER, room.id, { text: 'x', parent: before.id, operationId: op(), host })).status).toBe(404);
    expect((await laptop.rooms.read(ADA, room.id, new URLSearchParams({ host }))).status).toBe(404);
    world.isOnline = false;
    expect((await laptop.rooms.read(OWNER, room.id, new URLSearchParams({ host }))).status).toBe(503);
    expect((await laptop.rooms.list(OWNER)).body).toMatchObject({ rooms: [], unreachable: ['desk'] });
  });
  // The link ends: its operator and its bots are out.
  endManagedBotRoomMembersOf(IDS.laptop, world.now);
  expect((await look(room.id)).members.map(({ address }) => address)).toEqual(['operator/desk', 'ops/desk', 'docs/desk']);
  expect((await desk.rooms.read(machine('laptop'), room.id, new URLSearchParams())).status).toBe(404);
});

it('one operation is one post, a file goes with a post only to who reads it, and a credential goes nowhere', async () => {
  const room = await makeRoom();
  const body = { operationId: op() };
  const first = await post(room.id, '@docs hi', body);
  expect(await post(room.id, '@docs hi', body)).toMatchObject({ status: 200, post: { id: first.post.id } });
  expect((await post(room.id, '@docs other', body)).code).toBe('operation-reused');
  expect((await post(room.id, `Use ${['ghp', 'a'.repeat(36)].join('_')}`)).code).toBe('holds-a-secret');
  const { file } = (await desk.rooms.addFile(ADA, room.id, { name: 'heron.txt', type: 'text/plain', contentBase64: Buffer.from('Heron').toString('base64') })).body as { file: { id: string } };
  expect((await post(room.id, 'mine', { files: [file.id] })).code).toBe('unknown-file');
  expect((await post(room.id, '@docs look', { files: [file.id], direct: true }, ADA)).post.files).toMatchObject([{ name: 'heron.txt' }]);
  expect((await desk.rooms.file(ADA, file.id, new URLSearchParams()))?.bytes.toString()).toBe('Heron');
  expect(await desk.rooms.file(OWNER, file.id, new URLSearchParams())).toBeNull();
  await later(0);
  // Files from a room need their own yes at the bot.
  expect((await look(room.id, ADA)).posts.at(-1)!.runs[0]).toMatchObject({ status: 'refused', code: 'files-not-approved' });

  const closed = await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() });
  expect(closed.body).toMatchObject({ room: { isClosed: true } });
  expect((await post(room.id, 'late')).code).toBe('room-closed');
  expect((await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() })).status).toBe(409);
});
