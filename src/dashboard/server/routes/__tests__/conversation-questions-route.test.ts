/** PAN-7670 WI-3: GET /api/conversations/:name/questions. The worker job runs in this process. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConversationQuestions } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transcript = vi.hoisted(() => ({ path: '', starts: [] as number[] }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-reads.js')>()),
  resolveSessionFile: vi.fn(async () => transcript.path || null),
}));
vi.mock('../../services/dashboard-db-task.js', () => ({
  runDashboardDbJob: async (_operation: string, payload: Parameters<typeof import('../../services/conversation/questions-job.js').conversationQuestionsJob>[0]) =>
    (await import('../../services/conversation/questions-job.js')).conversationQuestionsJob(payload),
}));
vi.mock('../../../../lib/costs/transcript-line-stream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/costs/transcript-line-stream.js')>();
  return {
    ...actual,
    streamCompleteLines: (...args: Parameters<typeof actual.streamCompleteLines>) => {
      transcript.starts.push(args[2]?.startOffset ?? 0);
      return actual.streamCompleteLines(...args);
    },
  };
});

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, recordConversationHandoff } = await import('../../../../lib/overdeck/conversations.js');
const { recordMessageOrigin } = await import('../../../../lib/overdeck/message-origins.js');
const { conversationQuestionsRouteLayer } = await import('../conversation-questions.js');

let home: string;
let clock = 0;
const nextAt = (): string => new Date(Date.UTC(2026, 11, 27, 10) + (clock += 1000)).toISOString();
const line = (record: object): string => `${JSON.stringify({ timestamp: nextAt(), ...record })}\n`;
const user = (id: string, content: unknown): string => line({ type: 'user', uuid: id, message: { role: 'user', content } });
const answer = (id: string, text: string, extra: object = {}): string =>
  line({ type: 'assistant', uuid: id, message: { id: `m-${id}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra });

async function get(name: string): Promise<{ status: number; body: ConversationQuestions }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/conversations/${name}/questions`, { headers: { Origin: 'http://localhost:3011' } }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationQuestionsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = response.body as unknown as { body?: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as ConversationQuestions };
}
const rows = async (name: string) => (await get(name)).body.rows.map((row) => [row.messageId, row.answer?.messageId ?? null, row.waits?.question]);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7670-questions-route-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  transcript.path = join(home, 'session.jsonl');
  transcript.starts.length = 0;
  clock = 0;
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/conversations/:name/questions', () => {
  it('lists the questions of a Claude conversation with their answers', async () => {
    createConversation({ name: 'c1', tmuxSession: 'conv-c1', cwd: home });
    recordMessageOrigin({ session: 'conv-c1', text: 'Ticket 4242 is done', origin: 'agent', sender: 'agent-pan-9', now: Date.UTC(2026, 11, 27, 9, 59) });
    writeFileSync(transcript.path, [
      user('u1', 'Why is the disk slow?'),
      line({ type: 'assistant', uuid: 'p1', message: { id: 'm', stop_reason: 'tool_use', content: [{ type: 'text', text: 'I look at the disk.' }] } }),
      answer('s1', 'A subagent says something.', { isSidechain: true }),
      answer('l1', 'You have reached your limit.', { isApiErrorMessage: true }),
      answer('a1', 'The disk is almost full now. Shall I clean it up?'),
      user('u2', 'Ticket 4242 is done'),
      answer('a2', 'Good, that ticket is done.'),
      user('u3', 'And the network?'),
    ].join(''));
    const { status, body } = await get('c1');
    expect(status).toBe(200);
    expect(body).toMatchObject({ complete: true, tracksSeen: true });
    expect(body.rows).toEqual([
      expect.objectContaining({
        id: 'u1', position: 0, label: 'Why is the disk slow?', isNew: false,
        answer: { messageId: 'a1', position: expect.any(Number), at: '2026-12-27T10:00:05.000Z', sentence: 'The disk is almost full now.' },
        waits: { question: 'Shall I clean it up?', messageId: 'a1', position: expect.any(Number), at: '2026-12-27T10:00:05.000Z' },
      }),
      expect.objectContaining({ id: 'u3', answer: null }),
    ]);
  });

  it('reads only the new bytes, and forgets a file that was replaced', async () => {
    createConversation({ name: 'c2', tmuxSession: 'conv-c2', cwd: home });
    const first = user('u1', 'Why is the disk slow?');
    writeFileSync(transcript.path, first);
    expect(await rows('c2')).toEqual([['u1', null, undefined]]);
    appendFileSync(transcript.path, answer('a1', 'The disk is almost full.'));
    expect(await rows('c2')).toEqual([['u1', 'a1', undefined]]);
    expect(transcript.starts).toEqual([0, first.length]);

    writeFileSync(transcript.path, user('u9', 'Another file, is it?'));
    expect(await rows('c2')).toEqual([['u9', null, undefined]]);
    rmSync(transcript.path);
    expect(await rows('c2')).toEqual([]);
  });

  it('waits for AskUserQuestion until its result, also when that comes in a later step', async () => {
    createConversation({ name: 'c3', tmuxSession: 'conv-c3', cwd: home });
    writeFileSync(transcript.path, user('u1', 'Paint the garage') + line({
      type: 'assistant', uuid: 'q1',
      message: { id: 'm', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which color?' }] } }] },
    }));
    expect(await rows('c3')).toEqual([['u1', null, 'Which color?']]);
    appendFileSync(transcript.path, user('r1', [{ type: 'tool_result', tool_use_id: 't1', content: 'Green' }]));
    expect(await rows('c3')).toEqual([['u1', null, undefined]]);
  });

  it('sees the result of AskUserQuestion that names the tool itself', async () => {
    createConversation({ name: 'c8', tmuxSession: 'conv-c8', cwd: home });
    writeFileSync(transcript.path, [
      user('u1', 'Which tool is best?'),
      line({ type: 'assistant', uuid: 'k1', message: { id: 'm', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which tool do you like?' }] } }] } }),
    ].join(''));
    expect(await rows('c8')).toEqual([['u1', null, 'Which tool do you like?']]);
    appendFileSync(transcript.path, user('r1', [{ type: 'tool_result', tool_use_id: 't1', content: 'AskUserQuestion' }]));
    expect(await rows('c8')).toEqual([['u1', null, undefined]]);
  });

  it('leaves out the document of a handoff', async () => {
    createConversation({ name: 'source', tmuxSession: 'conv-source', cwd: home });
    createConversation({ name: 'c4', tmuxSession: 'conv-c4', cwd: home });
    recordConversationHandoff('source', 'c4', join(home, 'handoff.md'));
    writeFileSync(transcript.path, user('u1', 'the handoff') + user('u2', 'Is it ready?'));
    expect(await rows('c4')).toEqual([['u2', null, undefined]]);
  });

  it('lists the questions of a Codex conversation, with the last text of a finished turn', async () => {
    createConversation({ name: 'c5', tmuxSession: 'conv-c5', cwd: home, harness: 'codex' });
    mkdirSync(join(home, 'codex-home', 'sessions'), { recursive: true });
    transcript.path = join(home, 'codex-home', 'sessions', 'rollout-1.jsonl');
    const event = (payload: object): string => line({ type: 'event_msg', payload });
    writeFileSync(transcript.path, [
      event({ type: 'user_message', message: 'Why is the disk slow?' }),
      event({ type: 'agent_message', message: 'I look at the disk first.' }),
      event({ type: 'agent_message', message: 'The disk is almost full now.' }),
      event({ type: 'task_complete' }),
      event({ type: 'user_message', message: 'And the network, is it fine?' }),
      event({ type: 'agent_message', message: 'The network is fine. Shall I test it again?' }),
    ].join(''));
    const running = (await get('c5')).body;
    expect(running).toMatchObject({ complete: true, tracksSeen: true });
    expect(running.rows.map((row) => row.answer?.sentence ?? null)).toEqual(['The disk is almost full now.', null]);

    appendFileSync(transcript.path, event({ type: 'task_complete' }));
    expect((await get('c5')).body.rows[1]).toMatchObject({ answer: { sentence: 'The network is fine. Shall I test it again?' }, waits: { question: 'Shall I test it again?' } });
  });

  it('takes a text of a Codex conversation as an answer only when its turn ended, and the first one', async () => {
    createConversation({ name: 'c7', tmuxSession: 'conv-c7', cwd: home, harness: 'codex' });
    mkdirSync(join(home, 'codex-home', 'sessions'), { recursive: true });
    transcript.path = join(home, 'codex-home', 'sessions', 'rollout-3.jsonl');
    const event = (payload: object): string => line({ type: 'event_msg', payload });
    const answers = async () => (await get('c7')).body.rows.map((row) => row.answer?.sentence ?? null);
    writeFileSync(transcript.path, [
      event({ type: 'user_message', message: 'Why is the disk full?' }),
      event({ type: 'agent_message', message: 'I will inspect the logs of the disk.' }),
      event({ type: 'turn_aborted' }),
      event({ type: 'user_message', message: 'Look at the disk again please.' }),
    ].join(''));
    expect(await answers()).toEqual([null, null]);
    appendFileSync(transcript.path, [
      event({ type: 'agent_message', message: 'The logs take all of the space.' }), event({ type: 'task_complete' }),
      event({ type: 'agent_message', message: 'The build of today passed as well.' }), event({ type: 'task_complete' }),
    ].join(''));
    expect(await answers()).toEqual(['The logs take all of the space.', 'The logs take all of the space.']);
  });

  it('has the oldest questions of a Codex conversation that is longer than the window of the server', async () => {
    createConversation({ name: 'c6', tmuxSession: 'conv-c6', cwd: home, harness: 'codex' });
    mkdirSync(join(home, 'codex-home', 'sessions'), { recursive: true });
    transcript.path = join(home, 'codex-home', 'sessions', 'rollout-2.jsonl');
    const event = (payload: object): string => line({ type: 'event_msg', payload });
    const log = 'x'.repeat(1024 * 1024);
    const exchange = (index: number): string => event({ type: 'user_message', message: `What is in log ${index}? ${log}` })
      + event({ type: 'agent_message', message: `Log ${index} has only marks.` }) + event({ type: 'task_complete' });
    writeFileSync(transcript.path, Array.from({ length: 20 }, (_, index) => exchange(index)).join(''));
    const { getCachedMessages } = await import('../../../../lib/overdeck/conversation-reads.js');
    expect((await getCachedMessages(transcript.path, false)).messages.length).toBeLessThan(40);

    const answersOf = async () => (await get('c6')).body.rows.map((row) => row.answer?.sentence);
    const expected = Array.from({ length: 20 }, (_, index) => `Log ${index} has only marks.`);
    expect(await answersOf()).toEqual(expected);
    appendFileSync(transcript.path, exchange(20));
    expect(await answersOf()).toEqual([...expected, 'Log 20 has only marks.']);
  });

  it('has nothing to say without a transcript, and refuses an unknown name', async () => {
    createConversation({ name: 'c6', tmuxSession: 'conv-c6', cwd: home });
    transcript.path = '';
    expect((await get('c6')).body).toEqual({ complete: true, tracksSeen: true, rows: [] });
    expect((await get('none')).status).toBe(404);
  });
});
