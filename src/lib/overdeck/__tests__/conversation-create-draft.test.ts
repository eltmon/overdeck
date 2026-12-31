/**
 * PAN-6034 (WI-3): POST /api/conversations with Home's draft attachments.
 * handleConversationCreate runs prepareFirstMessage before the row exists,
 * moves the draft folder, and hands the composed text to the real
 * startConversationRuntime, whose `deliver` seam captures it (spawn and
 * readiness are faked).
 */
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createConversation: vi.fn((opts: Record<string, unknown>) => ({
    id: 1,
    status: 'active',
    createdAt: new Date().toISOString(),
    ...opts,
  })),
  emitOnly: vi.fn(),
}));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  listProjectsAsync: async () => [],
}));

// PAN-8169: create stores the row and its first message through this module.
vi.mock('../kept-start.js', () => ({
  createKeptConversation: mocks.createConversation,
  wakeKeptStart: vi.fn(),
}));

vi.mock('../conversations.js', () => ({
  listConversations: vi.fn(() => []),
  getConversationByName: vi.fn(() => null),
  createConversation: mocks.createConversation,
  markConversationEnded: vi.fn(),
  markConversationActive: vi.fn(),
  updateLastAttached: vi.fn(),
  setConversationModel: vi.fn(),
  setConversationHarness: vi.fn(),
  backfillConversationModel: vi.fn(),
  archiveConversation: vi.fn(),
  removeFavorite: vi.fn(),
  updateSpawnError: vi.fn(),
  hasOtherActiveConversationOnTmuxSession: vi.fn(() => false),
}));

vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: mocks.emitOnly })),
}));

vi.mock('../../harness-resolve.js', () => ({
  resolveHarness: vi.fn(() => 'claude-code'),
  HarnessResolutionError: class HarnessResolutionError extends Error {},
}));

import { handleConversationCreate, startConversationRuntime } from '../conversation-runtime.js';

const DRAFT_ID = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';
const originalHome = process.env.OVERDECK_HOME;
let home: string;
let delivered: string[];
let runtimeStarted: Promise<void>;

beforeEach(async () => {
  vi.clearAllMocks();
  home = await mkdtemp(join(tmpdir(), 'pan-6034-create-'));
  process.env.OVERDECK_HOME = home;
  delivered = [];
  runtimeStarted = Promise.resolve();
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

async function draftFile(fileName: string): Promise<string> {
  const dir = join(home, 'conversation-attachments', `draft-${DRAFT_ID}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, fileName);
  await writeFile(path, 'bytes');
  return path;
}

/** The real runtime start with spawn and readiness faked and `deliver` captured. */
const startRuntime: typeof startConversationRuntime = (input) => {
  runtimeStarted = startConversationRuntime(input, {
    spawn: vi.fn(async () => undefined) as never,
    waitReady: vi.fn(async () => undefined) as never,
    deliver: vi.fn(async (_session: string, message: string) => {
      delivered.push(message);
      return { ok: true } as never;
    }) as never,
  });
  return runtimeStarted;
};

async function create(body: Record<string, unknown>) {
  const response = await handleConversationCreate({ model: 'claude-opus-5', ...body }, { generateAiTitle: vi.fn().mockResolvedValue(undefined), startRuntime });
  await runtimeStarted;
  const payload = response.body as { body?: Uint8Array } | null;
  return { status: response.status, json: JSON.parse(payload?.body ? new TextDecoder().decode(payload.body) : '{}') as Record<string, unknown> };
}

describe('handleConversationCreate with draft attachments (PAN-6034)', () => {
  it('moves the draft file into the conversation folder and delivers @<new path> first', async () => {
    const uploaded = await draftFile('a1.png');
    const { status, json } = await create({ message: 'what is this?', draftId: DRAFT_ID, attachments: [uploaded] });
    expect(status).toBe(201);
    const moved = join(home, 'conversation-attachments', String(json['name']), 'a1.png');
    expect(json['attachments']).toEqual([moved]);
    expect(existsSync(moved)).toBe(true);
    expect(existsSync(uploaded)).toBe(false);
    expect(delivered).toEqual([`@${moved}\nwhat is this?`]);
    expect(mocks.createConversation.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ title: 'what is this?', titleSource: 'auto' }));
  });

  it('refuses a path outside the draft folder and creates no row', async () => {
    const { status, json } = await create({ message: 'x', draftId: DRAFT_ID, attachments: [join(home, 'elsewhere.png')] });
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'One or more attached files are unavailable' });
    expect(mocks.createConversation).not.toHaveBeenCalled();
  });

  it('with deliverFirstMessage false, moves the files, returns their paths and delivers nothing', async () => {
    const uploaded = await draftFile('a1.png');
    const { status, json } = await create({ deliverFirstMessage: false, draftId: DRAFT_ID, attachments: [uploaded] });
    expect(status).toBe(201);
    expect(json['attachments']).toEqual([join(home, 'conversation-attachments', String(json['name']), 'a1.png')]);
    expect(delivered).toEqual([]);
  });

  it('delivers a plain first message byte for byte', async () => {
    const { status } = await create({ message: 'plain first message\nline two' });
    expect(status).toBe(201);
    expect(delivered).toEqual(['plain first message\nline two']);
  });

  it('refuses deliverFirstMessage false with a message, even without attachments', async () => {
    const { status, json } = await create({ message: 'hello', deliverFirstMessage: false });
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'message must be empty when deliverFirstMessage is false' });
    expect(mocks.createConversation).not.toHaveBeenCalled();
  });

  it('returns 500 with no row and the draft intact when the draft folder cannot be moved', async () => {
    const uploaded = await draftFile('a1.png');
    const root = join(home, 'conversation-attachments');
    // A read-only attachments root makes the rename fail (not as root, which ignores modes).
    if (process.getuid?.() === 0) return;
    await chmod(root, 0o555);
    try {
      const { status } = await create({ message: 'x', draftId: DRAFT_ID, attachments: [uploaded] });
      expect(status).toBe(500);
      expect(mocks.createConversation).not.toHaveBeenCalled();
      expect(existsSync(uploaded)).toBe(true);
      expect(delivered).toEqual([]);
    } finally {
      await chmod(root, 0o755);
    }
  });
});
