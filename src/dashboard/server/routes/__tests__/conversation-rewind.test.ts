/**
 * PAN-5852 WI-8 — the rewind service's documented 200/409/422/500 answers. The
 * transcript tier for the Claude happy path is the real one, with stop, resume and
 * delivery injected, so the locator change and the source sha256 are real.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@overdeck/contracts';

import type { ConversationRows } from '../../../../lib/conversations/conversation-rows.js';
import { REWIND_REASONS } from '../../../../lib/conversations/rewind-eligibility.js';
import { tryLockRewind, unlockRewind } from '../../../../lib/conversations/rewind-lock.js';
import { rewindConversationTranscript, type RewindTranscriptDeps } from '../../../../lib/conversations/rewind-transcript.js';
import { insertAgentQuestion, insertCodexQuestion, listLiveAgentQuestions } from '../../../../lib/overdeck/agent-question-records.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { defaultConversationRewindDeps, getRewindOptions, performRewind, type ConversationRewindDeps } from '../../services/conversation-rewind.js';

const NAME = 'conv-rewind-route';
const ATTACHMENTS = '/home/op/.overdeck/conversation-attachments/conv-rewind-route';
let root: string;
let previousHome: string | undefined;

function body(response: unknown): { status: number; json: Record<string, unknown> } {
  const typed = response as { status: number; body: { body?: unknown } };
  const raw = typed.body.body;
  const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : typeof raw === 'string' ? raw : '{}';
  return { status: typed.status, json: JSON.parse(text) as Record<string, unknown> };
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 12, 0, s)).toISOString();
const messages: ChatMessage[] = [
  { id: 'u1', role: 'user', text: 'first', createdAt: at(1) },
  { id: 'a1', role: 'assistant', text: 'one', createdAt: at(2), completedAt: at(2) },
  { id: 'u2', role: 'user', text: `@${ATTACHMENTS}/notes.txt\nFix the bug`, createdAt: at(3) },
  { id: 'a2', role: 'assistant', text: 'two', createdAt: at(4), completedAt: at(4) },
];

let conv: LegacyConversation;
let sessionFile: string;
let locators: string[];
let order: string[];

function rows(): ConversationRows {
  return { sessionFile, messages, workLog: [], compactBoundaries: [], compacting: false };
}

function transcriptDeps(): RewindTranscriptDeps {
  return {
    setLocator: (_name, locator) => { locators.push(locator); order.push('setLocator'); },
    stopRuntime: async () => { order.push('stop'); },
    resume: async () => { order.push('resume'); return { status: 200 }; },
    postHostOp: async () => ({ ok: true, response: { status: 200, body: {} } }),
    waitReady: async () => true,
    deliver: async () => ({ ok: true }),
    now: () => 1,
  };
}

function deps(overrides: Partial<ConversationRewindDeps> = {}): ConversationRewindDeps {
  return {
    getConversation: (name) => (name === NAME ? conv : null),
    readRows: async () => rows(),
    busy: async () => false,
    fileVerdict: async () => ({ available: true, snapshotId: 'rw-1-abcdef012345-aaaa', headMoved: false }),
    restoreFiles: async () => { order.push('restoreFiles'); return { safetyRef: 'rw-pre-9-abcdef012345-bbbb' }; },
    rewindTranscript: (target, input) => rewindConversationTranscript(target, input, transcriptDeps()),
    attachmentDir: () => ATTACHMENTS,
    endQuestions: () => {},
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-rewind-route-'));
  previousHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
  sessionFile = join(root, 'source.jsonl');
  writeFileSync(sessionFile, ['u1', 'a1', 'u2', 'a2'].map((uuid) => JSON.stringify({ type: uuid.startsWith('u') ? 'user' : 'assistant', uuid })).join('\n'));
  conv = {
    name: NAME, tmuxSession: 'conv-rewind-route', cwd: join(root, 'work'), harness: 'claude-code', status: 'active',
    forkStatus: null, origin: 'local', releasedTo: null, claudeSessionId: 'old', clearedToConvId: null,
  } as LegacyConversation;
  locators = [];
  order = [];
});

afterEach(() => {
  unlockRewind(NAME);
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('GET /api/conversations/:name/rewind/options (PAN-5852 FR-8)', () => {
  it('returns eligibility, file availability, the decomposed prompt and the last row id', async () => {
    const { status, json } = body(await getRewindOptions(NAME, 'u2', deps({
      fileVerdict: async () => ({ available: true, snapshotId: 's', headMoved: true }),
    })));
    expect(status).toBe(200);
    expect(json).toEqual({
      conversation: { ok: true },
      files: { available: true, headMoved: true },
      restore: { prompt: 'Fix the bug', attachments: [{ fileName: 'notes.txt', url: `/api/conversations/${NAME}/attachments/notes.txt` }] },
      lastRowId: 'a2',
    });
  });

  it('reports why files cannot be restored', async () => {
    const { json } = body(await getRewindOptions(NAME, 'u2', deps({ fileVerdict: async () => ({ available: false, reason: REWIND_REASONS.noSnapshot }) })));
    expect(json['files']).toEqual({ available: false, reason: REWIND_REASONS.noSnapshot });
  });

  it('reports an ineligible message', async () => {
    const { json } = body(await getRewindOptions(NAME, 'a1', deps()));
    expect(json['conversation']).toEqual({ ok: false, code: 'ineligible', reason: REWIND_REASONS.notUser });
  });

  it('answers 404 for an unknown conversation', async () => {
    expect(body(await getRewindOptions('nope', 'u2', deps())).status).toBe(404);
  });
});

describe('POST /api/conversations/:name/rewind (PAN-5852 FR-3 to FR-7)', () => {
  it('rewinds a Claude conversation: the locator changes and the source is unchanged', async () => {
    const before = sha256(sessionFile);
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2', restoreFiles: false }, deps()));
    expect(status).toBe(200);
    expect(json).toEqual({ filesRestored: false });
    expect(sha256(sessionFile)).toBe(before);
    expect(locators).toHaveLength(1);
    expect(locators[0]).not.toBe('old');
    expect(order).toEqual(['setLocator', 'stop', 'resume']);
  });

  it('restores the files first when asked, and reports the safety ref', async () => {
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2', restoreFiles: true }, deps()));
    expect(status).toBe(200);
    expect(json).toEqual({ filesRestored: true, safetyRef: 'rw-pre-9-abcdef012345-bbbb', headMoved: false });
    expect(order).toEqual(['restoreFiles', 'setLocator', 'stop', 'resume']);
  });

  describe('questions Codex asked (PAN-8359)', () => {
    let previousOverdeckHome: string | undefined;
    beforeEach(() => {
      previousOverdeckHome = process.env.OVERDECK_HOME;
      process.env.OVERDECK_HOME = join(root, 'overdeck');
      closeOverdeckDatabase();
    });
    afterEach(() => {
      closeOverdeckDatabase();
      if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = previousOverdeckHome;
    });

    const asker = { askerKind: 'conversation', askerId: NAME, issueId: null, recommended: null } as const;
    const endQuestions = defaultConversationRewindDeps.endQuestions;
    const open = () => listLiveAgentQuestions().map((question) => question.id);
    const askThree = () => {
      insertCodexQuestion({ ...asker, id: 'q-before', title: 'Before?', options: [], createdAtMs: Date.parse(at(2)) });
      insertCodexQuestion({ ...asker, id: 'q-after', title: 'After?', options: [], createdAtMs: Date.parse(at(4)) });
      insertAgentQuestion({ ...asker, id: 'q-pan-ask', title: 'Mine?', context: 'c', choices: [], careful: false, link: null, allowFreeAnswer: true, createdAtMs: Date.parse(at(4)) });
    };

    it('ends the ones after the message, and keeps earlier ones and those from pan ask', async () => {
      askThree();
      expect(body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2' }, deps({ endQuestions }))).status).toBe(200);
      expect(open()).toEqual(['q-before', 'q-pan-ask']);
    });

    it('keeps them all when the rewind fails', async () => {
      askThree();
      expect(body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2' }, deps({
        endQuestions,
        rewindTranscript: async () => { throw new Error('copy failed'); },
      }))).status).toBe(500);
      expect(open()).toHaveLength(3);
    });

    it('still reports the rewind when they cannot be ended', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2' }, deps({
        endQuestions: () => { throw new Error('database is locked'); },
      }))).status).toBe(200);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it('answers 409 stale when the conversation changed since the options were read', async () => {
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a1', restoreFiles: false }, deps()));
    expect(status).toBe(409);
    expect(json).toEqual({ code: 'stale', error: 'The conversation has changed. Select a message to rewind again.' });
    expect(order).toEqual([]);
  });

  it('answers 409 busy while the conversation is working', async () => {
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2' }, deps({ busy: async () => true })));
    expect(status).toBe(409);
    expect(json).toEqual({ code: 'busy', error: 'Interrupt the current turn before rewinding.' });
  });

  it('answers 409 rewinding while another rewind holds the lock', async () => {
    expect(tryLockRewind(NAME)).toBe(true);
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2' }, deps()));
    expect(status).toBe(409);
    expect(json['code']).toBe('rewinding');
    expect(order).toEqual([]);
  });

  it('answers 422 for an ineligible message and changes nothing', async () => {
    const before = sha256(sessionFile);
    const { status, json } = body(await performRewind(NAME, { messageId: 'a1', expectedLastRowId: 'a2' }, deps()));
    expect(status).toBe(422);
    expect(json).toEqual({ code: 'ineligible', error: REWIND_REASONS.notUser });
    expect(sha256(sessionFile)).toBe(before);
    expect(order).toEqual([]);
  });

  it('answers 422 when files are requested but there is no snapshot', async () => {
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2', restoreFiles: true }, deps({
      fileVerdict: async () => ({ available: false, reason: REWIND_REASONS.noSnapshot }),
    })));
    expect(status).toBe(422);
    expect(json).toEqual({ code: 'files-unavailable', error: REWIND_REASONS.noSnapshot });
    expect(order).toEqual([]);
  });

  it('answers 500 transcript-failed with the safety ref when the transcript fails after a file restore', async () => {
    const { status, json } = body(await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'a2', restoreFiles: true }, deps({
      rewindTranscript: async () => { throw new Error('copy failed'); },
    })));
    expect(status).toBe(500);
    expect(json).toEqual({
      code: 'transcript-failed',
      safetyRef: 'rw-pre-9-abcdef012345-bbbb',
      error: 'Files were restored, but the conversation could not be rewound: copy failed',
    });
  });

  it('releases the lock after every outcome', async () => {
    await performRewind(NAME, { messageId: 'u2', expectedLastRowId: 'stale' }, deps());
    expect(tryLockRewind(NAME)).toBe(true);
  });
});
