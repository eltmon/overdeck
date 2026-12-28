/**
 * PAN-4558: GET /api/agents/:id/conversation keeps its full body without
 * params, bounds it with `?window=initial`, pages it with `?before=`, and
 * serves omitted tool bodies from `/conversation/tool-body/:toolUseId`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeTimelineCursor, type ChatMessage, type WorkLogEntry } from '@overdeck/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/dashboard/server/routes/agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../src/dashboard/server/routes/agents/shared.js')>()),
  getAgentWorkspace: vi.fn(async () => '/workspace/feature-pan-4558'),
}));
vi.mock('../../../../../src/dashboard/server/services/conversation/claude-transcript-reader.js', () => ({
  withOpenToolCalls: (result: unknown) => result,
  readCachedClaudeTranscript: vi.fn(),
}));
vi.mock('../../../../../src/lib/agents/transcript-resolver.js', () => ({
  listAgentTranscriptCandidates: vi.fn(),
}));
vi.mock('../../../../../src/dashboard/server/services/agent-subagents.js', () => ({
  isSafeSubagentId: vi.fn((id: string) => /^[A-Za-z0-9_-]+$/.test(id)),
  listAgentSubagents: vi.fn(async () => []),
  resolveAgentSubagentTranscript: vi.fn(async () => null),
}));
vi.mock('../../../../../src/lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../src/lib/agents.js')>()),
  getAgentState: vi.fn(() => null),
}));

const { buildAgentConversationWindowResult, buildAgentOutlineResult, buildAgentQuestionsResult, buildAgentToolBodyResult } = await import('../../../../../src/dashboard/server/routes/agents/conversation.js');
const { readCachedClaudeTranscript } = await import('../../../../../src/dashboard/server/services/conversation/claude-transcript-reader.js');
const { listAgentTranscriptCandidates } = await import('../../../../../src/lib/agents/transcript-resolver.js');
const { resolveAgentSubagentTranscript } = await import('../../../../../src/dashboard/server/services/agent-subagents.js');

const TEST_DIR = mkdtempSync(join(tmpdir(), 'pan-4558-agent-window-'));
const transcript = join(TEST_DIR, 'session.jsonl');
const subagentTranscript = join(TEST_DIR, 'agent-sub.jsonl');
writeFileSync(transcript, '{}\n');
writeFileSync(subagentTranscript, '{}\n');

function at(i: number): string {
  return new Date(Date.UTC(2026, 9, 19) + i * 1000).toISOString();
}

function parseResult(n: number, prefix = '') {
  const messages: ChatMessage[] = [];
  const workLog: WorkLogEntry[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) messages.push({ id: `${prefix}m${i}`, role: 'user', text: `message ${i}`, createdAt: at(i), sequence: i });
    else workLog.push({ id: `${prefix}t${i}`, createdAt: at(i), label: 'Bash', tone: 'tool', result: 'r'.repeat(i === 201 ? 9_000 : 10), sequence: i });
  }
  return { messages, workLog, streaming: false, totalCost: 2, byteOffset: 10, pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: n, mtimeMs: 0 };
}

interface Body {
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  window?: { cursor: string | null; hasOlder: boolean; transcript?: string };
  totalCost?: number;
}

function ids(body: Body): string[] {
  return [...body.messages.map((m) => m.id), ...body.workLog.map((w) => w.id)];
}

beforeEach(() => {
  vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'claude', path: transcript }] as never);
  vi.mocked(readCachedClaudeTranscript).mockImplementation(async (path: string) =>
    parseResult(path === transcript ? 300 : 120, path === transcript ? '' : 'sub-') as never);
  vi.mocked(resolveAgentSubagentTranscript).mockResolvedValue({ kind: 'claude', path: subagentTranscript } as never);
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('buildAgentConversationWindowResult (PAN-4558)', () => {
  it('returns the full body without params', async () => {
    const result = await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams());
    const body = result.body as Body;
    expect(result.status).toBe(200);
    expect(body.messages.length + body.workLog.length).toBe(300);
    expect(body.window).toBeUndefined();
    expect(body.workLog.find((w) => w.id === 't201')!.result).toHaveLength(9_000);
  });

  it('bounds the body with window=initial', async () => {
    const result = await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial'));
    const body = result.body as Body;
    expect(body.messages.length + body.workLog.length).toBe(75);
    expect(body.window?.hasOlder).toBe(true);
    expect(body.window?.transcript).toMatch(/^\d+:\d+$/);
    expect(body.totalCost).toBe(2);
  });

  it('pages to the first entry with no duplicates', async () => {
    const first = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial'))).body as Body;
    const all = ids(first);
    let window = first.window!;
    while (window.hasOlder) {
      const query = new URLSearchParams({ before: window.cursor!, limit: '50' });
      const page = (await buildAgentConversationWindowResult('agent-pan-4558', query)).body as Body;
      expect(decodeTimelineCursor(page.window!.cursor!)).not.toBeNull();
      all.push(...ids(page));
      window = page.window!;
    }
    expect(all).toHaveLength(300);
    expect(new Set(all).size).toBe(300);
  });

  it('projects tool bodies on a page', async () => {
    const first = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial'))).body as Body;
    const page = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams({ before: first.window!.cursor!, limit: '200' }))).body as Body;
    const t201 = page.workLog.find((w) => w.id === 't201')!;
    expect(t201.result).toBeUndefined();
    expect(t201.resultBytes).toBe(9_000);
    expect(t201.bodyOmitted).toBe(true);
  });

  it('combines window=initial with subagentId', async () => {
    const body = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial&subagentId=sub'))).body as Body;
    expect(body.messages.length + body.workLog.length).toBe(75);
    expect(ids(body).every((id) => id.startsWith('sub-'))).toBe(true);
  });

  it('says who sent each message on the window and on a page, but not on a subagent (PAN-7204)', async () => {
    const first = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial'))).body as Body;
    expect(first.messages.every((m) => m.kind === 'typed')).toBe(true);
    const page = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams({ before: first.window!.cursor!, limit: '20' }))).body as Body;
    expect(page.messages.every((m) => m.kind === 'typed')).toBe(true);
    const sub = (await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('window=initial&subagentId=sub'))).body as Body;
    expect(sub.messages.some((m) => m.kind !== undefined)).toBe(false);
  });

  it('rejects a malformed cursor with 400', async () => {
    const result = await buildAgentConversationWindowResult('agent-pan-4558', new URLSearchParams('before=nope'));
    expect(result).toEqual({ status: 400, body: { error: 'Invalid cursor' } });
  });
});

describe('buildAgentOutlineResult (PAN-7204)', () => {
  const url = '/api/agents/agent-pan-4558/conversation/outline';

  it('answers the outline of a Claude session in the same shape as a conversation', async () => {
    const file = join(TEST_DIR, 'outline.jsonl');
    writeFileSync(file, ['Work on it', 'Review found two problems'].map((content, i) =>
      `${JSON.stringify({ type: 'user', uuid: `u${i}`, timestamp: at(i), message: { role: 'user', content } })}\n`).join(''));
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'claude', path: file }] as never);
    const { status, body } = await buildAgentOutlineResult('agent-pan-4558', url);
    expect(status).toBe(200);
    expect(body).toMatchObject({ supported: true, complete: true, transcript: expect.stringMatching(/^\d+:\d+:\d+$/), rows: [{ messageId: 'u0', position: 0, kind: 'typed' }, { messageId: 'u1' }] });
    const next = await buildAgentOutlineResult('agent-pan-4558', `${url}?after=0`);
    expect(next.body).toMatchObject({ rows: [{ messageId: 'u1' }] });
  });

  it('refuses a wrong position, a missing transcript and a harness without an index', async () => {
    expect((await buildAgentOutlineResult('agent-pan-4558', `${url}?after=x`)).status).toBe(400);
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'codex', path: transcript }] as never);
    expect(await buildAgentOutlineResult('agent-pan-4558', url)).toEqual({ status: 200, body: { supported: false, transcript: null, complete: true, rows: [] } });
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([]);
    expect((await buildAgentOutlineResult('agent-pan-4558', url)).status).toBe(404);
  });
});

describe('buildAgentQuestionsResult (PAN-7670)', () => {
  it('lists the questions of a Claude session, without a new mark', async () => {
    const file = join(TEST_DIR, 'questions.jsonl');
    writeFileSync(file, [
      { type: 'user', uuid: 'u0', timestamp: at(0), message: { role: 'user', content: 'Is it ready?' } },
      { type: 'assistant', uuid: 'a1', timestamp: at(1), message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Yes, it is ready since noon.' }] } },
    ].map((record) => `${JSON.stringify(record)}\n`).join(''));
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'claude', path: file }] as never);
    expect(await buildAgentQuestionsResult('agent-pan-4558')).toEqual({ status: 200, body: {
      complete: true, tracksSeen: false,
      rows: [expect.objectContaining({ id: 'u0', isNew: false, answer: expect.objectContaining({ messageId: 'a1', sentence: 'Yes, it is ready since noon.' }) })],
    } });
  });

  it('refuses a missing transcript', async () => {
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([]);
    expect((await buildAgentQuestionsResult('agent-pan-4558')).status).toBe(404);
  });
});

describe('buildAgentToolBodyResult (PAN-4558)', () => {
  it('returns the full entry for a known id', async () => {
    const result = await buildAgentToolBodyResult('agent-pan-4558', 't201');
    expect(result.status).toBe(200);
    expect((result.body as { entry: WorkLogEntry }).entry.result).toHaveLength(9_000);
  });

  it('returns 404 for an unknown id', async () => {
    expect(await buildAgentToolBodyResult('agent-pan-4558', 'toolu_missing')).toEqual({ status: 404, body: { error: 'Tool entry not found' } });
  });

  it('reads the subagent transcript with subagentId', async () => {
    const result = await buildAgentToolBodyResult('agent-pan-4558', 'sub-t1', { subagentId: 'sub' });
    expect((result.body as { entry: WorkLogEntry }).entry.id).toBe('sub-t1');
  });
});

describe('Codex agent bodies keep server-internal fields off the wire (PAN-5211)', () => {
  const codexTranscript = join(TEST_DIR, 'rollout-codex.jsonl');
  const codexLine = (type: string, payload: object) => JSON.stringify({ type, timestamp: '2026-11-13T00:00:00.000Z', payload });
  writeFileSync(codexTranscript, [
    codexLine('event_msg', { type: 'user_message', message: 'run it' }),
    codexLine('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'call_1' }),
    codexLine('response_item', { type: 'function_call_output', call_id: 'call_1', output: 'a.ts' }),
  ].join('\n') + '\n');

  beforeEach(() => {
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'codex', path: codexTranscript }] as never);
    vi.mocked(resolveAgentSubagentTranscript).mockResolvedValue({ kind: 'codex', path: codexTranscript } as never);
  });

  it.each([
    ['the plain body', new URLSearchParams()],
    ['the subagent body', new URLSearchParams('subagentId=sub')],
  ])('omits toolResultLocations and historyStartOffset from %s', async (_label, query) => {
    const result = await buildAgentConversationWindowResult('agent-pan-5211', query);

    expect(result.status).toBe(200);
    const body = result.body as Body & Record<string, unknown>;
    expect(body.workLog.map((w) => w.result)).toEqual(['a.ts']);
    expect(body).not.toHaveProperty('toolResultLocations');
    expect(body).not.toHaveProperty('historyStartOffset');
    const wire = JSON.stringify(body);
    expect(wire).not.toContain('toolResultLocations');
    expect(wire).not.toContain('historyStartOffset');
  });
});

describe('bounded Codex agent windows (PAN-5211)', () => {
  const bigTranscript = join(TEST_DIR, 'rollout-bounded.jsonl');
  // 20 messages of 1 Mi characters pass the 16 Mi in-memory cap, so the window slides.
  writeFileSync(bigTranscript, Array.from({ length: 20 }, (_, i) => JSON.stringify({
    type: 'event_msg', timestamp: at(i), payload: { type: 'user_message', message: `${i} ${'b'.repeat(1024 * 1024)}` },
  })).join('\n') + '\n');

  beforeEach(() => {
    vi.mocked(listAgentTranscriptCandidates).mockResolvedValue([{ kind: 'codex', path: bigTranscript }] as never);
  });

  it('marks ?window=initial bounded', async () => {
    const result = await buildAgentConversationWindowResult('agent-pan-5211', new URLSearchParams('window=initial'));

    expect(result.status).toBe(200);
    const body = result.body as Body & { window?: { bounded?: boolean; hasOlder: boolean } };
    expect(body.window).toMatchObject({ hasOlder: true, bounded: true });
    expect(body).not.toHaveProperty('historyStartOffset');
  });
});

