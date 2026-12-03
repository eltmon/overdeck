/**
 * PAN-5852 WI-5: per-tier rewind dispatch. Stop, resume, host ops and delivery are
 * injected, so no live harness runs; transcripts are real temp files.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Codex revert path is exercised through a declared tier: CODEX_CAPABILITIES ships
// conversationRewind 'none' after checkpoint C-1, but the native-revert code stays tested.
vi.mock('@overdeck/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@overdeck/contracts')>();
  return {
    ...actual,
    getHarnessBehavior: (harness: Parameters<typeof actual.getHarnessBehavior>[0]) => {
      const behavior = actual.getHarnessBehavior(harness);
      return harness === 'codex'
        ? { ...behavior, capabilities: { ...behavior.capabilities, conversationRewind: 'native-revert' as const } }
        : behavior;
    },
  };
});

import type { ChatMessage } from '@overdeck/contracts';

import { KEPT_HISTORY_SEED_MARKER } from '../../../../src/lib/conversations/kept-history-seed.js';
import {
  rewindConversationTranscript,
  RewindTranscriptError,
  type RewindTranscriptDeps,
} from '../../../../src/lib/conversations/rewind-transcript.js';
import { adoptForkedClaudeSessions, resetForkAdoptionCachesForTest, type ForkAdoptionDeps } from '../../../../src/lib/overdeck/conversation-fork-adoption.js';
import type { LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../../../../src/lib/runtimes/storage/claude-code.js';

let root: string;
let previousHome: string | undefined;
let previousOverdeckHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-rewind-dispatch-'));
  previousHome = process.env.HOME;
  previousOverdeckHome = process.env.OVERDECK_HOME;
  process.env.HOME = join(root, 'home');
  process.env.OVERDECK_HOME = join(root, 'overdeck');
  mkdirSync(process.env.HOME, { recursive: true });
  mkdirSync(process.env.OVERDECK_HOME, { recursive: true });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = previousOverdeckHome;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function conversation(overrides: Partial<LegacyConversation>): LegacyConversation {
  return {
    name: 'conv-a', tmuxSession: 'conv-rewind-a', cwd: join(root, 'work'), harness: 'claude-code', status: 'active',
    claudeSessionId: 'old-session', forkStatus: null, clearedToConvId: null,
    ...overrides,
  } as LegacyConversation;
}

function fakeDeps(order: string[], overrides: Partial<RewindTranscriptDeps> = {}): RewindTranscriptDeps & { locators: string[]; delivered: string[] } {
  const locators: string[] = [];
  const delivered: string[] = [];
  return {
    locators,
    delivered,
    setLocator: (_name, locator) => { order.push('setLocator'); locators.push(locator); },
    stopRuntime: async () => { order.push('stop'); },
    resume: async () => { order.push('resume'); return { status: 200 }; },
    postHostOp: async () => ({ ok: true, response: { status: 200, body: { ok: true } } }),
    waitReady: async () => { order.push('waitReady'); return true; },
    deliver: async (_conv, message) => { order.push('deliver'); delivered.push(message); return { ok: true }; },
    now: () => 1_765_000_000_000,
    ...overrides,
  };
}

const noKept = { messages: [] as ChatMessage[], workLog: [] };

const claudeLines = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
  { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
  { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
];

function writeClaudeSource(): string {
  const path = join(root, 'source.jsonl');
  writeFileSync(path, `${claudeLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return path;
}

describe('rewindConversationTranscript — Claude transcript-copy (D-8)', () => {
  it('records a new file that ends before the cut, leaves the source unchanged, then stops and resumes', async () => {
    const conv = conversation({});
    const source = writeClaudeSource();
    const before = sha256(source);
    const order: string[] = [];
    const deps = fakeDeps(order);

    await rewindConversationTranscript(conv, { sessionFile: source, cut: { rowId: 'u2', userOrdinal: 2 }, kept: noKept }, deps);

    expect(order).toEqual(['setLocator', 'stop', 'resume']);
    expect(sha256(source)).toBe(before);
    const [locator] = deps.locators;
    const copied = join(claudeProjectsRoot(process.env.HOME!), encodeClaudeProjectDir(conv.cwd), `${locator}.jsonl`);
    const uuids = readFileSync(copied, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { uuid: string }).uuid);
    expect(uuids).toEqual(['u1', 'a1']);
  });

  it('records a fresh locator and keeps no file when the cut is the first message', async () => {
    const conv = conversation({});
    const order: string[] = [];
    const deps = fakeDeps(order);
    await rewindConversationTranscript(conv, { sessionFile: writeClaudeSource(), cut: { rowId: 'u1', userOrdinal: 1 }, kept: noKept }, deps);
    const projectDir = join(claudeProjectsRoot(process.env.HOME!), encodeClaudeProjectDir(conv.cwd));
    expect(readdirSync(projectDir)).toEqual([]);
    expect(deps.locators).toHaveLength(1);
    expect(order).toEqual(['setLocator', 'stop', 'resume']);
  });

  it('reports resume-failed when the runtime does not restart', async () => {
    const deps = fakeDeps([], { resume: async () => ({ status: 500, error: 'spawn failed' }) });
    const error = await rewindConversationTranscript(conversation({}), { sessionFile: writeClaudeSource(), cut: { rowId: 'u2', userOrdinal: 2 }, kept: noKept }, deps)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RewindTranscriptError);
    expect(error).toMatchObject({ code: 'resume-failed', status: 500 });
    expect((error as Error).message).toContain('spawn failed');
  });
});

describe('rewindConversationTranscript — Pi transcript-copy (D-9)', () => {
  it('writes the cut copy under the agent sessions dir and records its id', async () => {
    const conv = conversation({ harness: 'pi', tmuxSession: 'conv-rewind-pi' });
    const source = join(root, 'pi-source.jsonl');
    writeFileSync(source, [
      { type: 'session', version: 3, id: 'old', timestamp: '2026-11-14T03:59:10.465Z', cwd: '/w' },
      { type: 'message', id: 'p1', parentId: null, message: { role: 'user', content: 'a' } },
      { type: 'message', id: 'p2', parentId: 'p1', message: { role: 'assistant', content: 'b' } },
      { type: 'message', id: 'p3', parentId: 'p2', message: { role: 'user', content: 'c' } },
    ].map((line) => JSON.stringify(line)).join('\n'));
    const before = sha256(source);
    const order: string[] = [];
    const deps = fakeDeps(order);
    await rewindConversationTranscript(conv, { sessionFile: source, cut: { rowId: 'p3', userOrdinal: 2 }, kept: noKept }, deps);
    expect(sha256(source)).toBe(before);
    const sessionsDir = join(process.env.OVERDECK_HOME!, 'agents', 'conv-rewind-pi', 'sessions');
    const [file] = readdirSync(sessionsDir);
    expect(file).toMatch(new RegExp(`_${deps.locators[0]}\\.jsonl$`));
    expect(readFileSync(join(sessionsDir, file!), 'utf8').trim().split('\n')).toHaveLength(3);
    expect(order).toEqual(['setLocator', 'stop', 'resume']);
  });
});

describe('rewindConversationTranscript — Codex native-revert (D-10)', () => {
  it('posts the revert op with the user ordinal', async () => {
    const postHostOp = vi.fn(async () => ({ ok: true as const, response: { status: 200, body: { ok: true, beforeTurnId: 't2' } } }));
    const order: string[] = [];
    await rewindConversationTranscript(conversation({ harness: 'codex', tmuxSession: 'conv-codex' }), {
      sessionFile: join(root, 'rollout.jsonl'), cut: { rowId: 'codex-user-@120', userOrdinal: 2 }, kept: noKept,
    }, fakeDeps(order, { postHostOp }));
    expect(postHostOp).toHaveBeenCalledWith('conv-codex', { op: 'revert', userOrdinal: 2 });
    expect(order).toEqual([]);
  });

  it('rejects with harness-refused when the host answers 409', async () => {
    const postHostOp = async () => ({ ok: true as const, response: { status: 409, body: { code: 'harness-refused', error: 'Codex thread has no turn 2' } } });
    const error = await rewindConversationTranscript(conversation({ harness: 'codex' }), {
      sessionFile: join(root, 'rollout.jsonl'), cut: { rowId: 'codex-user-@120', userOrdinal: 2 }, kept: noKept,
    }, fakeDeps([], { postHostOp })).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'harness-refused', status: 409, message: 'Codex thread has no turn 2' });
  });
});

describe('rewindConversationTranscript — fresh-replay (D-11, D-29)', () => {
  const kept = {
    messages: [
      { id: 'k1', role: 'user' as const, text: 'kept question', createdAt: '2026-12-02T12:00:00.000Z' },
      { id: 'k2', role: 'assistant' as const, text: 'kept answer', createdAt: '2026-12-02T12:00:01.000Z' },
    ],
    workLog: [],
  };

  it('moves the ACP transcript aside, starts fresh and delivers the kept history as a seed', async () => {
    const conv = conversation({ harness: 'acp', tmuxSession: 'conv-acp' });
    const agentDir = join(process.env.OVERDECK_HOME!, 'agents', 'conv-acp');
    mkdirSync(agentDir, { recursive: true });
    const transcript = join(agentDir, 'acp-session.jsonl');
    writeFileSync(transcript, '{"seq":1}\n{"seq":2}\n');
    const before = sha256(transcript);
    const order: string[] = [];
    const deps = fakeDeps(order);

    await rewindConversationTranscript(conv, { sessionFile: transcript, cut: { rowId: 'acp-user-3', userOrdinal: 2 }, kept }, deps);

    expect(existsSync(transcript)).toBe(false);
    const aside = join(agentDir, 'acp-session.rewound-1765000000000.jsonl');
    expect(sha256(aside)).toBe(before);
    expect(deps.locators[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(order).toEqual(['setLocator', 'stop', 'resume', 'waitReady', 'deliver']);
    expect(deps.delivered[0]!.startsWith(KEPT_HISTORY_SEED_MARKER)).toBe(true);
    expect(deps.delivered[0]).toContain('kept answer');
  });

  it('reports seed-failed when the agent never becomes ready, and never touches forkStatus', async () => {
    const deps = fakeDeps([], { waitReady: async () => false });
    const error = await rewindConversationTranscript(conversation({ harness: 'opencode', tmuxSession: 'conv-oc' }), {
      sessionFile: join(root, 'missing.jsonl'), cut: { rowId: 'acp-user-1', userOrdinal: 1 }, kept,
    }, deps).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'seed-failed', status: 500 });
    expect((error as Error).message).toContain('The conversation was rewound, but its history could not be delivered');
    expect(deps.delivered).toEqual([]);
  });

  it('refuses a harness whose tier is none', async () => {
    const error = await rewindConversationTranscript(conversation({ harness: 'muse' }), {
      sessionFile: join(root, 'x.jsonl'), cut: { rowId: 'x', userOrdinal: 1 }, kept,
    }, fakeDeps([])).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'harness-refused' });
  });
});

describe('fork adoption after a Claude rewind (PAN-5852 D-2, §2.9)', () => {
  it('never re-adopts the pre-rewind file, which stays a recorded locator', async () => {
    resetForkAdoptionCachesForTest();
    const projectDir = join(root, 'project');
    mkdirSync(projectDir, { recursive: true });
    const oldId = randomUUID();
    const newId = randomUUID();
    // The rewound copy shares the old file's lineage; the old file is newer on disk.
    writeFileSync(join(projectDir, `${newId}.jsonl`), `${JSON.stringify({ type: 'user', uuid: 'u1' })}\n`);
    writeFileSync(join(projectDir, `${oldId}.jsonl`), `${JSON.stringify({ type: 'user', uuid: 'u1' })}\n${JSON.stringify({ type: 'user', uuid: 'u2' })}\n`);
    const overdeckHome = join(root, 'adopt-home');
    mkdirSync(join(overdeckHome, 'agents', 'conv-rewind-a'), { recursive: true });
    // The index lists the old id AFTER the current one, the worst case for Source A.
    writeFileSync(join(overdeckHome, 'agents', 'conv-rewind-a', 'sessions.json'),
      `${JSON.stringify({ sessionId: newId, at: '2026-12-02T12:00:00Z' })}\n${JSON.stringify({ sessionId: oldId, at: '2026-12-02T12:00:01Z' })}\n`);
    const adopt = vi.fn();
    const deps: ForkAdoptionDeps = {
      overdeckHome: () => overdeckHome,
      claudeProjectDir: () => projectDir,
      isLocatorOwned: (sessionId) => sessionId === oldId,
      adopt,
      log: () => {},
      openLines: async function* (path: string) { for (const line of readFileSync(path, 'utf8').split('\n')) yield line; },
      readDir: async (path: string) => readdirSync(path),
    };
    await adoptForkedClaudeSessions([conversation({ claudeSessionId: newId, cwd: join(root, 'work') })], deps);
    expect(adopt).not.toHaveBeenCalled();
  });
});
