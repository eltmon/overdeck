/** PAN-8422: a deleted post or room leaves no word of it, on this computer and on a linked one. Two computers as in `rooms-two-computers.ts`. */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import type { ManagedBotRoomView } from '@overdeck/contracts';
import type { WorkspaceRow } from '../../../../../lib/workspaces/types.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import { ADA, answer, bots, type Computer, desk, DOCS, HOMES, IDS, laptop, later, look, machine, makeRoom, on, op, OPS_THERE, OWNER, post, ref, settle, world } from './rooms-two-computers.js';

const { getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { createConversation } = await import('../../../../../lib/overdeck/conversations.js');
const { aggregateDiscoveredSessionCost, findDiscoveredSessions, resetDiscoveredSessionsSchemaBootstrap, searchFtsSessions, updateEnrichment, upsertDiscoveredSession } = await import('../../../../../lib/overdeck/discovered-sessions.js');
const { confirmManagedBotBoundary, insertManagedBotGrant } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { startManagedBotChatSession } = await import('../chats-binding.js');
const { endManagedBotSharingWith } = await import('../rooms-unlink.js');
const { getManagedBotChat, listManagedBotChatMessages } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { keepManagedBotHostContext } = await import('../../../../../lib/overdeck/managed-bot-context.js');
const { listManagedBotHandoffs } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { AgentStateService } = await import('../../agent-state-service.js');
const { bodyToEvent } = await import('../../agent-event-utils.js');
const { emitAgentRuntimeEvent } = await import('../../../routes/agents/runtime-events.js');
const { memoryIdentityForConversation } = await import('../../../../../lib/memory/conversation-identity.js');

/** Not a word of anything else here. */
const MARKER = 'zebrafink';

const remove = (room: string, postId: string, who: DashboardCredential | null = OWNER, fields: Record<string, unknown> = {}) => desk.rooms.remove(who, room, { what: 'post', post: postId, ...fields });
const inboxOf = (where: Computer, bot: string) => on(where, () => listManagedBotHandoffs({ botId: bot }).filter(({ direction }) => direction === 'in'));

/** Every column of the database and every file of this computer that still has the marker. Transcripts stay, so their folder is left out. */
function traces(where: Computer): Promise<string[]> {
  return on(where, () => {
    const db = getOverdeckDatabase();
    const found: string[] = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'sessions_fts%'").all<{ name: string }>()) {
      for (const row of db.prepare(`SELECT * FROM \`${name}\``).all<Record<string, unknown>>()) {
        for (const [column, value] of Object.entries(row)) if (typeof value === 'string' && value.toLowerCase().includes(MARKER)) found.push(`${name}.${column}`);
      }
    }
    for (const entry of readdirSync(HOMES[where], { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      // The database was read above, row by row.
      if (!entry.isFile() || path.startsWith(join(HOMES[where], 'projects')) || entry.name.startsWith('overdeck.db')) continue;
      if (path.includes(MARKER) || readFileSync(path, 'utf8').includes(MARKER)) found.push(relative(HOMES[where], path).split('/')[0]!);
    }
    return [...new Set(found)].sort();
  });
}

function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const READS = { kind: 'activity', activity: 'working', tool: 'Read', toolDescription: `id-${MARKER}.txt`, hookName: 'PostToolUse' };
/** One event of an agent, as the heartbeat door keeps it. */
function keepEvent(terminal: string, body: Record<string, unknown>): void {
  const event = bodyToEvent(terminal, body, new Date(world.now).toISOString())!;
  getOverdeckDatabase().prepare('INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)').run(event['type'], world.now, JSON.stringify(event['payload']));
}
/** What the hooks of an agent write in its folder (`sync-sources/hooks`), and the copy of a message it got. */
function keepNotes(where: Computer, terminal: string): void {
  const folder = join(HOMES[where], 'agents', terminal);
  for (const name of ['activity.jsonl', 'pending-events.jsonl', 'pending-events.jsonl.draining.1', 'mail/1.delivered.md']) write(join(folder, name), JSON.stringify(READS));
  write(join(folder, 'sessions.json'), `{"sessionId":"id-${terminal}"}\n`);
}

/** What a real session leaves here besides the chat: this setup has no agents. Answers the transcript. */
function seedSession(where: Computer, chatId: string): Promise<{ name: string; locator: string; transcript: string }> {
  return on(where, () => {
    // Done once for each process, and here are two computers in one.
    resetDiscoveredSessionsSchemaBootstrap();
    const db = getOverdeckDatabase();
    const name = getManagedBotChat(chatId)!.conversation!;
    // A `/clear` in the session went on under another name.
    createConversation({ name: `${name}-next`, tmuxSession: `conv-${name}-next`, cwd: '/work', claudeSessionId: `id-${name}-next`, title: `${MARKER} title` });
    const idOf = (of: string): string => db.prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(of)!.id;
    db.prepare('UPDATE conversations SET title = ?, cleared_to_conv_id = ? WHERE name = ?').run(`${MARKER} first title`, idOf(`${name}-next`), name);
    const locator = `id-${name}`;
    db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, 'claude-code', ?, 1)").run(idOf(name), locator);
    db.prepare("INSERT INTO conversation_scheduled_messages (conversation_id, text, status, not_before, created_at, updated_at) VALUES (?, ?, 'pending', 1, 1, 1)").run(idOf(name), `later ${MARKER}`);
    db.prepare('INSERT INTO conversation_bookmarks (conversation_id, message_id, label, created_at, updated_at) VALUES (?, ?, ?, 1, 1)').run(idOf(name), 'm1', `${MARKER} mark`);
    db.prepare("INSERT INTO favorites (type, item_id, created_at) VALUES ('conversation', ?, 1)").run(name);
    db.prepare("INSERT INTO message_origins (session, preview, origin, sent_at) VALUES (?, ?, 'you', 1)").run(`conv-${name}`, `${MARKER} preview`);
    const transcript = write(join(HOMES[where], 'projects', `${locator}.jsonl`), `{"text":"${MARKER}"}\n`);
    db.prepare('INSERT INTO transcript_index (path, dev, ino, byte_offset, version) VALUES (?, 1, 1, 1, 1)').run(transcript);
    db.prepare("INSERT INTO transcript_outline (path, position, message_id, kind, preview) VALUES (?, 0, 'm1', 'user', ?)").run(transcript, MARKER);
    db.prepare("INSERT INTO transcript_facts (path, position, message_id, kind, facts) VALUES (?, 0, 'm1', 'user', ?)").run(transcript, JSON.stringify({ text: MARKER }));
    const scanned = { jsonlPath: transcript, harness: 'claude-code' as const, sessionId: locator, estimatedCost: 2, filesTouched: [`/files/${MARKER}.txt`] };
    const { id } = upsertDiscoveredSession(scanned);
    updateEnrichment(id, { enrichmentLevel: 1, enrichmentModel: 'test', summary: `${MARKER} summary`, tags: [MARKER] });
    keepManagedBotHostContext(chatId, `${MARKER} context`);
    for (const terminal of [`conv-${name}`, `conv-${name}-next`]) {
      keepEvent(terminal, READS);
      keepEvent(terminal, { kind: 'waiting_start', reason: 'user_question', message: `Which ${MARKER}?` });
      keepEvent(terminal, { kind: 'model_set', model: 'claude-sonnet-5-6' });
      keepNotes(where, terminal);
    }
    write(join(HOMES[where], 'conversation-attachments', name, `${MARKER}.txt`), MARKER);
    return { name, locator, transcript };
  });
}

describe('delete-post.ac1: every copy on this computer', () => {
  it('leaves no word of a deleted post in the database or the folders', async () => {
    const room = await makeRoom();
    const mayHaveFiles = await desk.handoffs.setPeer(OWNER, DOCS, { peer: IDS.desk, label: 'Rooms', send: false, receive: true, files: true, revision: 0, operationId: op() });
    expect(mayHaveFiles.status).toBe(200);
    const { file } = (await desk.rooms.addFile(OWNER, room.id, { name: `${MARKER}.txt`, type: 'text/plain', contentBase64: Buffer.from(MARKER).toString('base64') })).body as { file: { id: string } };
    const { post: kept } = await post(room.id, 'Something else');
    const { post: sent } = await post(room.id, `@docs look at the ${MARKER}`, { files: [file.id] });
    await later(0);
    await answer('desk', sent.id, 'docs', `The ${MARKER} is fine.`);
    await later();
    const { post: reply } = await post(room.id, '@docs and now?', { parent: sent.id });
    await later(0);
    expect(await answer('desk', reply.id, 'docs', 'All good.')).toContain(MARKER);
    await later();
    const chats = (await inboxOf('desk', DOCS)).map(({ chatId }) => chatId!);
    expect(chats).toHaveLength(2);
    const sessions = [await seedSession('desk', chats[0]!), await seedSession('desk', chats[1]!)];
    const transcripts = sessions.map(({ transcript }) => readFileSync(transcript, 'utf8'));

    // Each row of the table in the PRD has it first, else the check below proves nothing.
    expect(await traces('desk')).toEqual([
      'agents', 'conversation-attachments', 'conversation_bookmarks.label', 'conversation_scheduled_messages.text', 'conversations.title', 'discovered_session_files.file_path', 'discovered_session_tags.tag',
      'discovered_sessions.files_touched', 'discovered_sessions.summary', 'discovered_sessions.tags', 'events.payload', 'managed-bot-files', 'managed_bot_chat_files.name', 'managed_bot_chat_messages.files', 'managed_bot_chat_messages.text',
      'managed_bot_handoffs.reply', 'managed_bot_handoffs.text', 'managed_bot_host_contexts.text', 'managed_bot_jobs.text', 'managed_bot_notes.text', 'managed_bot_room_posts.text',
      'message_origins.preview', 'transcript_facts.facts', 'transcript_outline.preview',
    ]);

    keepEvent('agent-pan-1', { ...READS, toolDescription: 'other.txt' });

    const first = await remove(room.id, sent.id);
    expect(first).toMatchObject({ status: 200, body: { deleted: 1 } });
    await later();
    expect(await traces('desk')).toEqual([]);
    expect(sessions.map(({ transcript }) => readFileSync(transcript, 'utf8'))).toEqual(transcripts);

    // Nothing else goes from the event log or the folder of the agent.
    const agentEvents = getOverdeckDatabase().prepare("SELECT type, COUNT(*) AS n FROM events WHERE type LIKE 'agent.%' GROUP BY type ORDER BY type").all();
    expect(agentEvents).toEqual([{ type: 'agent.activity_changed', n: 1 }, { type: 'agent.model_set', n: 4 }]);
    expect(sessions.map(({ name }) => readdirSync(join(HOMES.desk, 'agents', `conv-${name}`)))).toEqual([['sessions.json'], ['sessions.json']]);

    const { posts } = await look(room.id);
    expect(posts.map(({ id, state, text, thread }) => [id, state, text, thread])).toEqual([[kept.id, 'posted', 'Something else', null], [sent.id, 'deleted', '', null], [reply.id, 'posted', '@docs and now?', sent.id]]);
    expect(posts[1]).toMatchObject({ files: [], runs: [], copies: [], mayDelete: false });
    // The answer to the post that stays is an answer to that post.
    expect(posts[2]!.runs).toMatchObject([{ status: 'answered', reply: 'All good.' }]);
    expect(await desk.rooms.file(OWNER, file.id, new URLSearchParams())).toBeNull();
    expect(await remove(room.id, sent.id)).toMatchObject({ status: 200, body: { deleted: 1 } });

    // delete-post.ac5: the sessions are in no list and no search, a new scan brings nothing back, and the money stays.
    const scanned = { jsonlPath: sessions[0]!.transcript, harness: 'claude-code' as const, sessionId: sessions[0]!.locator, estimatedCost: 2, filesTouched: [`/files/${MARKER}.txt`] };
    upsertDiscoveredSession(scanned);
    expect(await traces('desk')).toEqual([]);
    expect([findDiscoveredSessions(), searchFtsSessions(MARKER, {}), aggregateDiscoveredSessionCost().totalCost]).toEqual([[], [], 4]);
    expect(sessions.map(({ name }) => getOverdeckDatabase().prepare('SELECT title, archived_at IS NOT NULL AS archived, content_deleted_at IS NOT NULL AS hidden FROM conversations WHERE name = ?').get(`${name}-next`)))
      .toEqual([{ title: 'Deleted post', archived: 1, hidden: 1 }, { title: 'Deleted post', archived: 1, hidden: 1 }]);
  });

  it('deletes what a hook of the stopped agent still writes, and refuses what it reports later', async () => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, `@docs look at the ${MARKER}`);
    await later(0);
    await answer('desk', sent.id, 'docs', 'Fine.');
    const terminal = `conv-${getManagedBotChat((await inboxOf('desk', DOCS))[0]!.chatId!)!.conversation!}`;
    const report = async (): Promise<unknown[]> => {
      const emitted: unknown[] = [];
      const service = { emit: (event: unknown) => Effect.sync(() => { emitted.push(event); }) };
      await Effect.runPromise(emitAgentRuntimeEvent(terminal, READS, new Date(world.now).toISOString()).pipe(Effect.provideService(AgentStateService, service as never)));
      return emitted;
    };
    expect(await report()).toHaveLength(1);
    world.lateHook = () => {
      keepEvent(terminal, READS);
      keepNotes('desk', terminal);
    };
    await remove(room.id, sent.id);
    await later();
    expect([await traces('desk'), await report()]).toEqual([[], []]);
  });

  it('keeps no folder of a session that was about to start when its post was deleted', async () => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, `@docs look at the ${MARKER}`);
    await later(0);
    const chat = getManagedBotChat((await inboxOf('desk', DOCS))[0]!.chatId!)!;
    const [message] = listManagedBotChatMessages(chat.id, 0, 10);
    const started = await startManagedBotChatSession(chat, { messageId: message!.id, request: message!.text, files: [], text: message!.text }, {
      now: () => world.now, workingDirectory: async () => '/work', storeConversation: () => undefined, launchConversation: () => undefined,
      placeFiles: async (name) => {
        write(join(HOMES.desk, 'conversation-attachments', name, `${MARKER}.txt`), MARKER);
        await remove(room.id, sent.id);
        await later();
        return '';
      },
    });
    expect([started.ok, await traces('desk')]).toEqual([false, []]);
  });

  it('gives no project memory to a session that answers a request, and keeps it for other chats of a bot', async () => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, '@docs look');
    await later(0);
    await answer('desk', sent.id, 'docs', 'Fine.');
    const chatId = (await inboxOf('desk', DOCS))[0]!.chatId!;
    const name = getManagedBotChat(chatId)!.conversation!;
    const workspace = { id: 'ws', projectId: 'site', issueId: null } as unknown as WorkspaceRow;
    const identity = () => memoryIdentityForConversation({ workspaceId: 'ws', cwd: '/work', tmuxSession: `conv-${name}`, harness: 'claude-code' }, 's', { getWorkspaceById: () => workspace });
    expect(identity()).toBeNull();
    getOverdeckDatabase().prepare('UPDATE managed_bot_chats SET thread_key = ? WHERE id = ?').run('mbj_00000000000000000000000000000000', chatId);
    expect(identity()).toBeNull();
    getOverdeckDatabase().prepare("UPDATE managed_bot_chats SET thread_key = 'chat:mine' WHERE id = ?").run(chatId);
    expect(identity()).toMatchObject({ projectId: 'site', workspaceId: 'ws' });
  });

  it('tries again when the agent cannot be stopped, and empties nothing before that', async () => {
    const room = await makeRoom();
    const { post: sent } = await post(room.id, `@docs look at the ${MARKER}`);
    await later(0);
    world.canStop = false;
    await remove(room.id, sent.id);
    await later(0);
    expect((await look(room.id)).posts[0]).toMatchObject({ state: 'deleted', copies: [{ computer: 'desk', state: 'asked', code: 'stop-failed' }] });
    expect(await traces('desk')).toContain('managed_bot_chat_messages.text');
    // Ada wrote nothing of it, so she does not hear who still has a copy.
    expect((await look(room.id, ADA)).posts[0]).toMatchObject({ state: 'deleted', copies: [] });
    world.canStop = true;
    await later(4_000);
    expect(await traces('desk')).not.toEqual([]);
    await later(1_000);
    expect(await traces('desk')).toEqual([]);
    expect((await look(room.id)).posts[0]!.copies).toEqual([]);
  });
});

describe('delete-post.ac2: who may delete what', () => {
  const INTERNAL: DashboardCredential = { kind: 'internal-token' };
  const AGENT: DashboardCredential = { kind: 'token', tokenId: 't-agent', scopes: ['operate', 'tell'], agentId: 'agent-pan-1', agentKind: 'agent' };
  const TOKEN: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['admin'] };
  const CONNECTOR: DashboardCredential = { kind: 'connector', tokenId: 't', clientId: 'c', connectorKey: 'k', scopes: ['operate'] };
  const THERE = machine('laptop');
  const AGENT_THERE = { ...THERE, actor: { agentId: 'agent-pan-2' } } as unknown as DashboardCredential;
  const DEVICE: DashboardCredential = { kind: 'device', deviceId: 'd', scopes: ['admin'] };
  const PHONE: DashboardCredential = { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['admin'] };

  it('lets the operator in person delete what they read, and everybody else their own', async () => {
    const room = await makeRoom();
    for (const who of [OWNER, DEVICE, PHONE]) {
      const { post: ofAda } = await post(room.id, 'From Ada', {}, ADA);
      expect((await look(room.id, who)).posts.at(-1)).toMatchObject({ id: ofAda.id, mayDelete: true });
      expect((await remove(room.id, ofAda.id, who)).status).toBe(200);
    }
    const { post: mine } = await post(room.id, 'From me');
    const { post: ofAda } = await post(room.id, 'From Ada', {}, ADA);
    const { post: fromThere } = await post(room.id, 'From there', {}, THERE);
    const { post: direct } = await post(room.id, '@docs only us', { direct: true }, ADA);
    for (const who of [ADA, THERE]) {
      expect((await look(room.id, who)).posts.filter(({ state }) => state === 'posted').map(({ mine: own, mayDelete }) => own === mayDelete)).not.toContain(false);
      expect((await remove(room.id, mine.id, who)).status).toBe(403);
    }
    expect((await remove(room.id, direct.id)).status).toBe(404);
    for (const who of [INTERNAL, AGENT, TOKEN, CONNECTOR, AGENT_THERE, null]) expect([who?.kind, (await remove(room.id, mine.id, who)).status]).toEqual([who?.kind, 403]);
    expect((await look(room.id, INTERNAL)).posts.some(({ mayDelete }) => mayDelete)).toBe(false);

    // A viewer, in a closed room.
    const { id } = room.members.find(({ name }) => name === 'ada')!;
    const { revision } = ((await desk.rooms.change(OWNER, room.id, { action: 'role', member: id, role: 'viewer', revision: room.revision, operationId: op() })).body as { room: ManagedBotRoomView }).room;
    await desk.rooms.change(OWNER, room.id, { action: 'close', revision, operationId: op() });
    expect([(await remove(room.id, ofAda.id, ADA)).status, (await remove(room.id, direct.id, ADA)).status, (await remove(room.id, fromThere.id, THERE)).status, (await remove(room.id, mine.id)).status]).toEqual([200, 200, 200, 200]);
    expect((await remove(room.id, 'mbrp_none')).status).toBe(404);
    expect((await desk.rooms.remove(OWNER, room.id, { what: 'everything' })).status).toBe(400);
  });

  it('sends nothing to the computer of a room for an agent or a program', async () => {
    const room = await makeRoom();
    const { post: sent } = await post(room.id, 'From there', {}, THERE);
    await on('laptop', async () => {
      const host = IDS.desk;
      for (const who of [INTERNAL, AGENT, TOKEN, CONNECTOR, ADA]) expect((await laptop.rooms.remove(who, room.id, { what: 'post', post: sent.id, host })).status).toBe(403);
    });
    expect((await look(room.id)).posts[0]!.state).toBe('posted');
    await on('laptop', async () => expect((await laptop.rooms.remove(OWNER, room.id, { what: 'post', post: sent.id, host: IDS.desk })).status).toBe(200));
    expect((await look(room.id)).posts[0]!.state).toBe('deleted');
  });
});

describe('delete-post.ac3 and ac4: threads, and work on a deleted post', () => {
  it('keeps the thread of a deleted first post together, and a later bot hears only the rest', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, `The ${MARKER}`);
    const { post: second } = await post(room.id, 'I saw it', { parent: first.id });
    await remove(room.id, first.id);
    const { post: third } = await post(room.id, '@docs what do you think?', { parent: second.id });
    expect((await look(room.id)).posts.map(({ id, thread }) => [id, thread])).toEqual([[first.id, null], [second.id, first.id], [third.id, first.id]]);
    await later(0);
    const read = await answer('desk', third.id, 'docs', 'Fine.');
    expect(read).toContain('I saw it');
    expect(read).not.toContain(MARKER);
    expect(await post(room.id, 'late', { parent: first.id })).toMatchObject({ status: 404, code: 'unknown-post' });
  });

  it('calls off a request that is made while its post is deleted', async () => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, `@docs look at the ${MARKER}`);
    // The pass reads the post and waits for its first answer. Then the post goes.
    const passing = desk.rooms.pass();
    await remove(room.id, sent.id);
    await passing;
    await settle();
    await later();
    expect(await traces('desk')).toEqual([]);
    expect((await on('desk', () => listManagedBotHandoffs({ botId: DOCS }))).filter(({ status }) => status !== 'cancelled')).toEqual([]);
  });

  it('does not store an answer that comes after the deletion', async () => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, '@ops/laptop look');
    await later(0);
    await answer('laptop', sent.id, 'ops', `The ${MARKER}`);
    await remove(room.id, sent.id);
    await later();
    await later();
    expect(await traces('desk')).toEqual([]);
    expect((await on('desk', () => listManagedBotHandoffs({ postIds: [sent.id] })))[0]).toMatchObject({ status: 'cancelled', code: 'post-deleted', reply: null, text: '' });
  });

  it('takes the quote out of a later request at once, and lets its bot finish', async () => {
    const room = await makeRoom(bots);
    const { post: first } = await post(room.id, `The ${MARKER}`);
    const { post: second } = await post(room.id, '@docs sum it up', { parent: first.id });
    await later(0);
    await remove(room.id, first.id);
    const requests = await on('desk', () => listManagedBotHandoffs({ postIds: [second.id] }));
    expect(requests.map(({ direction, text }) => [direction, text])).toEqual([['out', '@docs sum it up']]);
    await later();
    const [chat] = await inboxOf('desk', DOCS);
    expect(listManagedBotChatMessages(chat!.chatId!, 0, 10)[0]).toMatchObject({ status: 'waiting' });
    await answer('desk', second.id, 'docs', 'Done.');
    await later();
    await later();
    expect((await look(room.id)).posts[1]!.runs).toMatchObject([{ status: 'answered', reply: 'Done.' }]);
    expect(await traces('desk')).toEqual([]);
  });

  it('never sends a planned post that was deleted, and shows nothing of it', async () => {
    const room = await makeRoom(bots);
    const { post: planned } = await post(room.id, `@docs the ${MARKER}`, { at: new Date(world.now + 3_600_000).toISOString() });
    await remove(room.id, planned.id);
    expect((await look(room.id)).posts).toEqual([]);
    await later(3_601_000);
    expect(await inboxOf('desk', DOCS)).toEqual([]);
    expect(await traces('desk')).toEqual([]);
  });
});

describe('linked-copies: what linked computers do', () => {
  const ask = async (text = `@ops/laptop look at the ${MARKER}`) => {
    const room = await makeRoom(bots);
    const { post: sent } = await post(room.id, text);
    await later(0);
    return { room, sent };
  };
  const copies = async (room: string) => (await look(room)).posts[0]!.copies;

  it('leaves no word of it on the other computer either, also when its access had ended before', async () => {
    const room = await makeRoom(bots);
    const mayHaveFiles = await on('laptop', () => laptop.handoffs.setPeer(OWNER, OPS_THERE, { peer: IDS.desk, label: 'Rooms', send: false, receive: true, files: true, revision: 0, operationId: op() }));
    expect(mayHaveFiles.status).toBe(200);
    const { file } = (await desk.rooms.addFile(OWNER, room.id, { name: `${MARKER}.txt`, type: 'text/plain', contentBase64: Buffer.from(MARKER).toString('base64') })).body as { file: { id: string } };
    const { post: sent } = await post(room.id, `@ops/laptop look at the ${MARKER}`, { files: [file.id] });
    await later(0);
    await answer('laptop', sent.id, 'ops', `The ${MARKER} is fine.`);
    await later();
    const [{ chatId }] = await inboxOf('laptop', OPS_THERE) as [{ chatId: string }];
    const { transcript } = await seedSession('laptop', chatId);
    expect(await traces('laptop')).toEqual(expect.arrayContaining([
      'agents', 'events.payload', 'conversation-attachments', 'conversation_scheduled_messages.text', 'conversations.title', 'discovered_sessions.summary', 'managed-bot-files', 'managed_bot_chat_files.name', 'managed_bot_chat_messages.text',
      'managed_bot_handoffs.reply', 'managed_bot_handoffs.text', 'managed_bot_jobs.text', 'managed_bot_notes.text', 'transcript_outline.preview',
    ]));
    await on('laptop', () => getOverdeckDatabase().prepare('UPDATE managed_bot_grants SET revoked_at = 1').run());

    await remove(room.id, sent.id);
    await later();
    expect([await traces('laptop'), await traces('desk'), await copies(room.id)]).toEqual([[], [], []]);
    expect(readFileSync(transcript, 'utf8')).toContain(MARKER);
  });

  it('asks a computer that is off until it is back, and says so meanwhile', async () => {
    const { room, sent } = await ask();
    world.isOnline = false;
    await remove(room.id, sent.id);
    await later(0);
    expect(await copies(room.id)).toEqual([{ computer: 'laptop', state: 'asked', code: 'host-offline' }]);
    // 5 s, 15 s, 60 s, and then a quarter of an hour.
    for (const ms of [5_000, 15_000, 60_000]) await later(ms);
    world.isOnline = true;
    await later(14 * 60_000);
    expect(await copies(room.id)).toHaveLength(1);
    await later(60_000);
    expect([await copies(room.id), await traces('laptop')]).toEqual([[], []]);
    expect((await inboxOf('laptop', OPS_THERE))[0]).toMatchObject({ status: 'cancelled', code: 'post-deleted' });
  });

  it('asks again after an older Overdeck was updated, and after an agent that could not be stopped', async () => {
    const { room, sent } = await ask();
    world.isOld = true;
    await remove(room.id, sent.id);
    await later(0);
    expect(await copies(room.id)).toEqual([{ computer: 'laptop', state: 'asked', code: 'host-too-old' }]);
    world.isOld = false;
    world.canStop = false;
    await later(5_000);
    expect(await copies(room.id)).toEqual([{ computer: 'laptop', state: 'asked', code: 'stop-failed' }]);
    expect(await traces('laptop')).toContain('managed_bot_chat_messages.text');
    world.canStop = true;
    await later(15_000);
    expect([await copies(room.id), await traces('laptop')]).toEqual([[], []]);
  });

  it('keeps nothing of a request that arrives after its deletion', async () => {
    world.lost = [];
    const { room, sent } = await ask();
    const [late] = world.lost;
    expect(JSON.stringify(late)).toContain(MARKER);
    world.lost = null;
    await remove(room.id, sent.id);
    await later(0);
    expect(await copies(room.id)).toEqual([]);
    const received = await on('laptop', () => laptop.handoffs.receive(machine('desk'), late));
    expect(received).toMatchObject({ status: 200, body: { status: 'cancelled' } });
    expect([await traces('laptop'), (await inboxOf('laptop', OPS_THERE)).map(({ chatId }) => chatId)]).toEqual([[], [null]]);
  });

  it('gives up when the computer is not linked any more, before or after the deletion', async () => {
    const { room, sent } = await ask();
    world.isOnline = false;
    await remove(room.id, sent.id);
    await later(0);
    endManagedBotSharingWith(IDS.laptop, world.now);
    expect(await copies(room.id)).toEqual([{ computer: 'laptop', state: 'gone', code: 'host-not-linked' }]);
    world.isOnline = true;
    await later();
    expect(await traces('laptop')).not.toEqual([]);

    const other = await makeRoom(bots);
    const { post: second } = await post(other.id, '@ops/laptop look');
    await later(0);
    world.isLinked = false;
    await remove(other.id, second.id);
    await later(0);
    expect(await copies(other.id)).toEqual([{ computer: 'laptop', state: 'gone', code: 'host-not-linked' }]);
  });

  it('lets a computer delete only what it sent, and no agent of it', async () => {
    const { sent } = await ask();
    const request = (await on('desk', () => listManagedBotHandoffs({ postIds: [sent.id] })))[0]!;
    const body = { to: request.to, correlationId: request.correlationId, origin: request.origin };
    await on('laptop', async () => {
      const stranger = { ...machine('desk'), environmentId: '33333333-3333-4333-8333-333333333333' } as DashboardCredential;
      const agent = { ...machine('desk'), actor: { agentId: 'agent-pan-1' } } as unknown as DashboardCredential;
      expect((await laptop.rooms.deleteRequest(stranger, request.id, body)).status).toBe(200);
      for (const who of [agent, OWNER, { kind: 'internal-token' } as const, null]) expect((await laptop.rooms.deleteRequest(who, request.id, body)).status).toBe(403);
      expect((await laptop.rooms.deleteRequest(machine('desk'), request.id, { ...body, to: 'nobody' })).status).toBe(400);
    });
    expect((await inboxOf('laptop', OPS_THERE)).find(({ peerHost }) => peerHost === IDS.desk)).toMatchObject({ status: 'acknowledged', text: expect.stringContaining(MARKER) as string });
  });

  it('passes the deletion on to a third bot that the second one asked', async () => {
    insertManagedBotGrant({ id: 'mbg_laptop', botId: DOCS, principal: { kind: 'machine', id: IDS.laptop, label: 'laptop' }, rights: ['view', 'request', 'reply'], projects: null }, null, world.now);
    const connect = (where: Computer, bot: string, peer: string) => on(where, () => (where === 'desk' ? desk : laptop).handoffs.setPeer(OWNER, bot, { peer, label: 'Other', send: true, receive: true, files: false, revision: 0, operationId: op() }));
    await connect('laptop', OPS_THERE, ref('desk', DOCS));
    await connect('desk', DOCS, ref('laptop', OPS_THERE));
    const { room, sent } = await ask();
    await answer('laptop', sent.id, 'ops', 'I asked another bot.');
    await on('laptop', async () => {
      const name = getManagedBotChat(listManagedBotHandoffs({ botId: OPS_THERE })[0]!.chatId!)!.conversation!;
      confirmManagedBotBoundary({ kind: 'conversation', id: name });
      const asked = await laptop.handoffs.ask({ kind: 'token', tokenId: 't-bot', scopes: ['tell'], agentId: name, agentKind: 'conversation' }, { to: ref('desk', DOCS), text: `Where is the ${MARKER}?`, operationId: op() });
      expect(asked.status).toBe(202);
    });
    expect((await inboxOf('desk', DOCS))[0]!.text).toContain(MARKER);
    await remove(room.id, sent.id);
    await later();
    await later();
    await later();
    expect([await traces('laptop'), await traces('desk')]).toEqual([[], []]);
    expect((await inboxOf('desk', DOCS))[0]).toMatchObject({ status: 'cancelled' });
  });
});

describe('delete-room: a closed room with everything in it', () => {
  const removeRoom = (room: string, who: DashboardCredential | null = OWNER, fields: Record<string, unknown> = {}) => desk.rooms.remove(who, room, { what: 'room', ...fields });
  const close = async (room: ManagedBotRoomView) => expect((await desk.rooms.change(OWNER, room.id, { action: 'close', revision: room.revision, operationId: op() })).status).toBe(200);
  const addFile = async (room: string) =>
    ((await desk.rooms.addFile(OWNER, room, { name: `${MARKER}.txt`, type: 'text/plain', contentBase64: Buffer.from(MARKER).toString('base64') })).body as { file: { id: string } }).file.id;
  const roomsOf = async (who: DashboardCredential) => ((await desk.rooms.list(who)).body as { rooms: { id: string }[] }).rooms.map(({ id }) => id);

  it('leaves nothing of the room, its files, its direct and planned posts and its open work, and another room as it was', async () => {
    const other = await makeRoom();
    await post(other.id, 'Stay here');
    const before = await look(other.id);
    const room = await makeRoom();
    const { post: sent } = await post(room.id, `The ${MARKER}`, { files: [await addFile(room.id)] });
    await addFile(room.id);
    await post(room.id, `@docs only us and the ${MARKER}`, { direct: true }, ADA);
    await post(room.id, `The ${MARKER} tomorrow`, { at: new Date(world.now + 86_400_000).toISOString() });
    await post(room.id, `@ops/laptop look at the ${MARKER}`);
    const { post: gone } = await post(room.id, 'Nothing');
    await remove(room.id, gone.id);
    await later(0);
    // Told to stop, and nobody has confirmed it.
    world.isOnline = false;
    await desk.rooms.stopWork(OWNER, room.id, { what: 'waiting' });
    await settle();
    await later(0);
    expect((await look(room.id)).open).toMatchObject([{ computer: 'laptop', isStopping: true }]);
    await close(room);

    const seen = await look(room.id);
    expect([seen.postCount, seen.posts.filter(({ state }) => state !== 'deleted').length, (await look(room.id, ADA)).postCount]).toEqual([4, 3, null]);
    expect(await removeRoom(room.id)).toEqual({ status: 200, body: { deleted: 4, asked: ['laptop'] } });
    const db = getOverdeckDatabase();
    const left = (table: string, column: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get<{ n: number }>(room.id)!.n;
    expect([left('managed_bot_rooms', 'id'), left('managed_bot_room_members', 'room_id'), left('managed_bot_room_posts', 'room_id'), left('managed_bot_chat_files', 'chat_id')]).toEqual([0, 0, 0, 0]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM managed_bot_room_runs WHERE post_id NOT IN (SELECT id FROM managed_bot_room_posts)').get()).toEqual({ n: 0 });
    expect(existsSync(join(HOMES.desk, 'managed-bot-files', room.id))).toBe(false);
    expect([await roomsOf(OWNER), await roomsOf(ADA), await roomsOf(machine('laptop'))]).toEqual([[other.id], [other.id], [other.id]]);
    expect([(await desk.rooms.read(OWNER, room.id, new URLSearchParams())).status, (await desk.rooms.file(OWNER, sent.files[0]!.id, new URLSearchParams()))]).toEqual([404, null]);
    expect(await look(other.id)).toEqual(before);

    // The ask goes on without the room, until the computer is back.
    for (const ms of [0, 5_000, 15_000]) await later(ms);
    expect(await traces('laptop')).not.toEqual([]);
    world.isOnline = true;
    await later(60_000);
    expect([await traces('laptop'), await traces('desk')]).toEqual([[], []]);
    expect(getOverdeckDatabase().prepare('SELECT state FROM managed_bot_deletions WHERE peer_host = ?').all(IDS.laptop)).toEqual([{ state: 'done' }]);
    expect((await removeRoom(room.id)).status).toBe(404);
  });

  it('is only for the operator in person, at the computer of the room, and only when the room is closed', async () => {
    const room = await makeRoom();
    await post(room.id, 'Hello');
    expect(await removeRoom(room.id)).toMatchObject({ status: 409, body: { code: 'room-open' } });
    await close(room);
    const agent: DashboardCredential = { kind: 'token', tokenId: 't-agent', scopes: ['operate', 'tell'], agentId: 'agent-pan-1', agentKind: 'agent' };
    for (const who of [ADA, machine('laptop'), { kind: 'internal-token' } as const, agent, null]) expect([who?.kind, (await removeRoom(room.id, who)).status]).toEqual([who?.kind, 403]);
    await on('laptop', async () => expect((await laptop.rooms.remove(OWNER, room.id, { what: 'room', host: IDS.desk })).status).toBe(403));
    expect((await look(room.id)).posts).toMatchObject([{ text: 'Hello', state: 'posted' }]);
    expect(await removeRoom(room.id)).toEqual({ status: 200, body: { deleted: 1, asked: [] } });
  });
});
