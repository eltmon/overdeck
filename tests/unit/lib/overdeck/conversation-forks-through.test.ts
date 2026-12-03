/**
 * PAN-5852 WI-10: Fork from here through POST /summary-fork with throughMessageId.
 * Session spawning is mocked (as in the other fork tests); transcripts, rows and the
 * database are real.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/conversations/summary-fork.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/conversations/summary-fork.js')>()),
  reserveSummaryForkSession: vi.fn(async () => ({ sessionId: `fork-${Math.random().toString(36).slice(2)}` })),
  generateSummaryForFork: vi.fn(() => new Promise(() => {})),
  authorHandoffExternal: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../../../src/lib/overdeck/conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/conversation-runtime.js')>()),
  resolveAllowedHarness: vi.fn(async (harness: unknown) => (typeof harness === 'string' ? harness : 'claude-code')),
  spawnConversationSession: vi.fn(async () => {}),
  waitForTmuxSession: vi.fn(async () => {}),
  isInsideGitWorkTree: vi.fn(async () => true),
}));

const { handleConversationSummaryFork, recoverStuckForks } = await import('../../../../src/lib/overdeck/conversation-forks.js');
const { forkCutFromRows, runForkThrough, FORK_MESSAGE_GONE } = await import('../../../../src/lib/overdeck/conversation-fork-through.js');
const { sessionFilePath } = await import('../../../../src/lib/runtimes/storage/claude-code.js');
const { createConversation, getConversationByName, listConversations, setForkRequest, updateForkStatus } = await import('../../../../src/lib/overdeck/conversations.js');
const { tryLockRewind, unlockRewind } = await import('../../../../src/lib/conversations/rewind-lock.js');

let testHome: string;
let originalHome: string | undefined;
let cwd: string;

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 12, 0, s)).toISOString();
const claudeLines = [
  { type: 'user', uuid: 'u1', timestamp: at(1), message: { role: 'user', content: 'first question' } },
  { type: 'assistant', uuid: 'a1', timestamp: at(2), message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'first answer' }] } },
  { type: 'user', uuid: 'u2', timestamp: at(3), message: { role: 'user', content: 'second question' } },
  { type: 'assistant', uuid: 'a2', timestamp: at(4), message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'second answer' }] } },
];

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function readBody(response: HttpServerResponse.HttpServerResponse): Promise<Record<string, unknown>> {
  return JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown>;
}

function seedClaudeSource(): string {
  const file = sessionFilePath(cwd, 'source-session');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${claudeLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  createConversation({ name: 'source', tmuxSession: 'conv-source-x', cwd, claudeSessionId: 'source-session', harness: 'claude-code', model: 'claude-opus-4-6', title: 'Source chat' });
  return file;
}

function uuidsIn(file: string): string[] {
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { uuid: string }).uuid);
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-5852-fork-through-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  // The Pi transcript detector matches `/.overdeck/agents/`, as in production.
  process.env.OVERDECK_HOME = join(testHome, '.overdeck');
  mkdirSync(process.env.OVERDECK_HOME, { recursive: true });
  const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
  closeOverdeckDatabase();
  cwd = join(testHome, 'project');
  mkdirSync(cwd, { recursive: true });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  unlockRewind('source');
  const { waitForInFlightForkPipelines } = await import('../../../../src/lib/overdeck/conversation-forks.js');
  await waitForInFlightForkPipelines(5_000);
  const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome; else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('Fork from here, Claude source (PAN-5852 D-22)', () => {
  it('copies up to the next user row, links the parent, and leaves the source untouched', async () => {
    const source = seedClaudeSource();
    const before = sha256(source);
    const response = await handleConversationSummaryFork('source', { throughMessageId: 'a1', expectedLastRowId: 'a2', forkMode: 'handoff', model: 'other-model', cwd: '/elsewhere' });
    const body = await readBody(response);
    expect(response.status).toBe(200);
    const fork = body['conversation'] as { name: string; claudeSessionId: string; parentConversationName: string; cwd: string; model: string; title: string };
    expect(fork).toMatchObject({ parentConversationName: 'source', cwd, model: 'claude-opus-4-6', title: 'Fork: Source chat' });
    const forkFile = sessionFilePath(cwd, fork.claudeSessionId);
    await vi.waitFor(() => expect(existsSync(forkFile)).toBe(true));
    expect(uuidsIn(forkFile)).toEqual(['u1', 'a1']);
    expect(sha256(source)).toBe(before);
    expect(getConversationByName('source')?.claudeSessionId).toBe('source-session');
    expect(JSON.parse(getConversationByName(fork.name)?.forkRequest ?? '{}')).toMatchObject({ throughMessageId: 'a1', forkMode: 'plain' });
  });

  it('copies the whole transcript when the response ends the last turn', async () => {
    seedClaudeSource();
    const response = await handleConversationSummaryFork('source', { throughMessageId: 'a2', expectedLastRowId: 'a2' });
    const fork = (await readBody(response))['conversation'] as { claudeSessionId: string };
    const forkFile = sessionFilePath(cwd, fork.claudeSessionId);
    await vi.waitFor(() => expect(existsSync(forkFile)).toBe(true));
    expect(uuidsIn(forkFile)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('answers 409 stale for a changed source and creates no conversation', async () => {
    seedClaudeSource();
    const response = await handleConversationSummaryFork('source', { throughMessageId: 'a1', expectedLastRowId: 'a1' });
    expect(response.status).toBe(409);
    expect(await readBody(response)).toEqual({ code: 'stale', error: 'The conversation has changed. Select a message to fork from again.' });
    expect(listConversations().map((conv) => conv.name)).toEqual(['source']);
  });

  it('answers 409 rewinding while the source is being rewound', async () => {
    seedClaudeSource();
    expect(tryLockRewind('source')).toBe(true);
    const response = await handleConversationSummaryFork('source', { throughMessageId: 'a1', expectedLastRowId: 'a2' });
    expect(response.status).toBe(409);
    expect((await readBody(response))['code']).toBe('rewinding');
  });

  it('refuses a row that is not a turn anchor', async () => {
    seedClaudeSource();
    const response = await handleConversationSummaryFork('source', { throughMessageId: 'u1', expectedLastRowId: 'a2' });
    expect(response.status).toBe(422);
    expect((await readBody(response))['code']).toBe('ineligible');
  });
});

describe('Fork from here, Pi source (PAN-5852 D-22)', () => {
  it('pins the source harness, model and cwd and resumes a cut copy', async () => {
    const agentDir = join(testHome, '.overdeck', 'agents', 'conv-pi-source');
    mkdirSync(join(agentDir, 'sessions'), { recursive: true });
    writeFileSync(join(agentDir, 'sessions', '2026-12-02T12-00-00-000Z_pi-source.jsonl'), [
      { type: 'session', version: 3, id: 'pi-source', timestamp: at(0), cwd },
      { type: 'message', id: 'p1', parentId: null, timestamp: at(1), message: { role: 'user', content: [{ type: 'text', text: 'pi question' }] } },
      { type: 'message', id: 'p2', parentId: 'p1', timestamp: at(2), message: { role: 'assistant', content: [{ type: 'text', text: 'pi answer' }], stopReason: 'stop' } },
      { type: 'message', id: 'p3', parentId: 'p2', timestamp: at(3), message: { role: 'user', content: [{ type: 'text', text: 'pi again' }] } },
      { type: 'message', id: 'p4', parentId: 'p3', timestamp: at(4), message: { role: 'assistant', content: [{ type: 'text', text: 'pi done' }], stopReason: 'stop' } },
    ].map((line) => JSON.stringify(line)).join('\n'));
    createConversation({ name: 'pi-src', tmuxSession: 'conv-pi-source', cwd, claudeSessionId: 'pi-source', harness: 'pi', model: 'pi-model', title: 'Pi chat' });

    const { readConversationRows } = await import('../../../../src/lib/conversations/conversation-rows.js');
    const rows = await readConversationRows(getConversationByName('pi-src')!);
    const ids = rows?.messages.map((row) => row.id) ?? [];
    expect(ids.length).toBeGreaterThanOrEqual(4);
    const response = await handleConversationSummaryFork('pi-src', {
      throughMessageId: ids[1], expectedLastRowId: ids[ids.length - 1], harness: 'claude-code', model: 'other', cwd: '/elsewhere',
    });
    expect(response.status).toBe(200);
    const fork = (await readBody(response))['conversation'] as { name: string; tmuxSession: string; harness: string; model: string; cwd: string };
    expect(fork).toMatchObject({ harness: 'pi', model: 'pi-model', cwd });
    await vi.waitFor(() => expect(getConversationByName(fork.name)?.forkStatus ?? null).toBeNull());
    const locator = getConversationByName(fork.name)?.claudeSessionId;
    const forkSessions = join(testHome, '.overdeck', 'agents', fork.tmuxSession, 'sessions');
    const copied = readFileSync(join(forkSessions, `${(await import('node:fs')).readdirSync(forkSessions)[0]}`), 'utf8').trim().split('\n');
    expect(copied[0]).toContain(`"id":"${locator}"`);
    expect(copied).toHaveLength(3);
  });
});

describe('Fork from here, fresh-replay source (PAN-5852 D-22)', () => {
  it('delivers a seed whose last Assistant block is the target response', async () => {
    const rows = {
      sessionFile: '/x.jsonl',
      messages: [
        { id: 'acp-user-1', role: 'user' as const, text: 'q1', createdAt: at(1) },
        { id: 'acp-asst-2', role: 'assistant' as const, text: 'target response', createdAt: at(2) },
        { id: 'acp-user-3', role: 'user' as const, text: 'q2', createdAt: at(3) },
        { id: 'acp-asst-4', role: 'assistant' as const, text: 'later response', createdAt: at(4) },
      ],
      workLog: [], compactBoundaries: [], compacting: false,
    };
    const cutAt = forkCutFromRows({ harness: 'opencode' }, rows, 'acp-asst-2')!;
    expect(cutAt).toMatchObject({ tier: 'fresh-replay', cut: { rowId: 'acp-user-3', userOrdinal: 2 }, responseUserOrdinal: 1 });
    const seeds: string[] = [];
    const conv = { name: 'fork-x', tmuxSession: 'conv-fork-x', harness: 'opencode' } as Parameters<typeof runForkThrough>[0];
    await runForkThrough(conv, { ...conv, name: 'src' }, 'sid', cutAt, '/x.jsonl', {
      ensureForkSessionReady: async () => {},
      deliverForkSeed: async (_conv, seed) => { seeds.push(seed); },
    });
    const blocks = seeds[0]!.split('\n\n').filter((block) => block.startsWith('### Assistant'));
    expect(blocks[blocks.length - 1]).toBe('### Assistant\ntarget response');
    expect(seeds[0]).not.toContain('later response');
  });
});

describe('Fork from here recovery (PAN-5852 D-22)', () => {
  it('fails the fork when the message is gone from the source, without copying anything', async () => {
    seedClaudeSource();
    createConversation({ name: 'stuck-fork', tmuxSession: 'conv-stuck-fork', cwd, claudeSessionId: 'stuck-session', harness: 'claude-code' });
    setForkRequest('stuck-fork', JSON.stringify({
      parentConversationName: 'source', sessionId: 'stuck-session', forkMode: 'plain', localSummaryOnly: false, handoffAuthor: 'external', throughMessageId: 'gone',
    }));
    updateForkStatus('stuck-fork', 'spawning');

    await recoverStuckForks();

    const stuck = getConversationByName('stuck-fork');
    expect(stuck?.forkStatus).toBe('failed');
    expect(stuck?.forkError).toBe(FORK_MESSAGE_GONE);
    expect(existsSync(sessionFilePath(cwd, 'stuck-session'))).toBe(false);
  });
});

describe('Fork from here, Codex source (PAN-5852 D-22)', () => {
  const codexRows = {
    sessionFile: '/rollout.jsonl',
    messages: [
      { id: 'codex-user-@0', role: 'user' as const, text: 'q1', createdAt: at(1) },
      { id: 'codex-asst-@10', role: 'assistant' as const, text: 'a1', createdAt: at(2) },
      { id: 'codex-user-@20', role: 'user' as const, text: 'q2', createdAt: at(3) },
      { id: 'codex-asst-@30', role: 'assistant' as const, text: 'a2', createdAt: at(4) },
      { id: 'codex-user-@40', role: 'user' as const, text: 'q3', createdAt: at(5) },
      { id: 'codex-asst-@50', role: 'assistant' as const, text: 'a3', createdAt: at(6) },
    ],
    workLog: [], compactBoundaries: [], compacting: false,
  };
  const forkConv = { name: 'codex-fork', tmuxSession: 'conv-codex-fork', harness: 'codex' } as Parameters<typeof runForkThrough>[0];
  const sourceConv = { name: 'codex-src', tmuxSession: 'conv-codex-src', harness: 'codex' } as Parameters<typeof runForkThrough>[1];
  const agentDir = (session: string) => join(process.env.OVERDECK_HOME!, 'agents', session);

  it('asks the source host for the turn of the second turn and writes the handshake before the fork starts', async () => {
    mkdirSync(agentDir('conv-codex-src'), { recursive: true });
    writeFileSync(join(agentDir('conv-codex-src'), 'codex-thread-id'), 'thread-source\n');
    // The tier is set here, not read from CODEX_CAPABILITIES, which live checkpoints may change.
    const cutAt = { ...forkCutFromRows({ harness: 'codex' }, codexRows, 'codex-asst-@30')!, tier: 'native-revert' as const };
    expect(cutAt.responseUserOrdinal).toBe(2);
    const postHostOp = vi.fn(async () => ({ ok: true as const, response: { status: 200, body: { turnId: 'turn-2' } } }));
    let handshakeAtStart: unknown = null;
    await runForkThrough(forkConv, sourceConv, 'sid', cutAt, '/rollout.jsonl', {
      ensureForkSessionReady: async () => {
        handshakeAtStart = JSON.parse(readFileSync(join(agentDir('conv-codex-fork'), 'codex-fork-from.json'), 'utf8'));
      },
      deliverForkSeed: async () => {},
      postHostOp,
      resolveRolloutPath: async () => '/codex-home/sessions/2026/12/02/rollout-x.jsonl',
    });
    expect(postHostOp).toHaveBeenCalledWith('conv-codex-src', { op: 'turn-id', userOrdinal: 2 });
    expect(handshakeAtStart).toEqual({ threadId: 'thread-source', path: '/codex-home/sessions/2026/12/02/rollout-x.jsonl', lastTurnId: 'turn-2' });
  });

  it('rejects with "Source Codex thread not found" and writes no handshake without a source thread id', async () => {
    const cutAt = { ...forkCutFromRows({ harness: 'codex' }, codexRows, 'codex-asst-@30')!, tier: 'native-revert' as const };
    const ensure = vi.fn(async () => {});
    await expect(runForkThrough(forkConv, sourceConv, 'sid', cutAt, '/rollout.jsonl', {
      ensureForkSessionReady: ensure,
      deliverForkSeed: async () => {},
      postHostOp: async () => ({ ok: true as const, response: { status: 200, body: { turnId: 'turn-2' } } }),
      resolveRolloutPath: async () => '/rollout.jsonl',
    })).rejects.toThrow('Source Codex thread not found');
    expect(existsSync(join(agentDir('conv-codex-fork'), 'codex-fork-from.json'))).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
  });
});
