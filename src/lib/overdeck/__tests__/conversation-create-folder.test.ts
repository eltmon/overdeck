/** PAN-8318 WI-2: POST /api/conversations starts a thing in its own folder, and a refused message makes none. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME when they load; it stands outside the home folder here.
const ROOT = mkdtempSync(join(tmpdir(), 'pan-8318-create-'));
const HOME = join(ROOT, 'Jörg Test');
const STATE = join(ROOT, 'overdeck-home');
vi.stubEnv('OVERDECK_HOME', STATE);
vi.stubEnv('HOME', HOME);

const row = vi.hoisted(() => ({ fails: false }));
vi.mock('../kept-start.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../kept-start.js')>();
  return {
    ...original,
    createKeptConversation: (...args: Parameters<typeof original.createKeptConversation>) => {
      if (row.fails) throw new Error('the row was not stored');
      return original.createKeptConversation(...args);
    },
  };
});
vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: () => ({ emitOnly: () => {} }) }));
vi.mock('../../harness-resolve.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-resolve.js')>()),
  resolveHarness: () => 'claude-code',
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { getConversationByName, listConversations } = await import('../conversations.js');
const { handleConversationCreate } = await import('../conversation-runtime.js');
const { TRACKER_VARIABLES } = await import('../../user-access.js');

const DRAFT_ID = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';
const draftDir = join(STATE, 'conversation-attachments', `draft-${DRAFT_ID}`);
const inHome = (...parts: string[]) => join(HOME, ...parts);
const started: string[] = [];

interface Answer { name: string; cwd: string; error?: string; attachments?: string[] }

async function send(body: Record<string, unknown>): Promise<{ status: number; answer: Answer }> {
  const response = await handleConversationCreate(
    { model: 'claude-opus-5-6', message: 'A space game', homeView: 'simple', ...body },
    { generateAiTitle: async () => undefined, startRuntime: async ({ cwd }) => { started.push(cwd); return { ok: true }; } },
  );
  return { status: response.status, answer: JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as Answer };
}

function draft(...names: string[]): string[] {
  mkdirSync(draftDir, { recursive: true });
  return names.map((name) => {
    writeFileSync(join(draftDir, name), name);
    return join(draftDir, name);
  });
}

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  row.fails = false;
  started.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const name of TRACKER_VARIABLES) vi.stubEnv(name, '');
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('a message without a project', () => {
  it('starts two things in two folders and adds nothing else to the home folder', async () => {
    const first = await send({});
    const second = await send({});

    expect([first.status, second.status]).toEqual([201, 201]);
    const folders = [inHome('Overdeck', 'A space game'), inHome('Overdeck', 'A space game 2')];
    expect([first.answer.cwd, second.answer.cwd]).toEqual(folders);
    expect(getConversationByName(second.answer.name)?.cwd).toBe(folders[1]);
    expect(started).toEqual(folders);
    expect(readdirSync(HOME)).toEqual(['Overdeck']);
  });

  it('copies the files of the message into the folder and keeps their paths in the message', async () => {
    const attachments = draft('aa6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b.png', 'bb6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b-notes.txt');

    const { status, answer } = await send({ draftId: DRAFT_ID, attachments });

    expect(status).toBe(201);
    expect(answer.cwd).toBe(inHome('Overdeck', 'A space game'));
    expect(readdirSync(join(answer.cwd, 'Pictures'))).toEqual(['Picture 1.png']);
    expect(readdirSync(join(answer.cwd, 'Files'))).toEqual(['notes.txt']);
    for (const path of answer.attachments ?? []) {
      expect(path).toContain('conversation-attachments/');
      expect(readFileSync(path, 'utf8')).not.toBe('');
    }
  });

  it('keeps the full view where it was', async () => {
    const { answer } = await send({ homeView: undefined });
    expect(answer.cwd).toBe(HOME);
    expect(readdirSync(HOME)).toEqual([]);
  });

  it.each([
    ['a message that is too long', { message: 'x'.repeat(50_001) }],
    ['a file that is not there', { draftId: DRAFT_ID, attachments: [join(draftDir, 'gone.png')] }],
    ['a folder without a project', { cwd: HOME }],
  ])('makes no folder for %s', async (_what, body) => {
    const { status } = await send(body);
    expect(status).toBe(400);
    expect(readdirSync(HOME)).toEqual([]);
  });

  it('takes the folder away when the row is not stored', async () => {
    row.fails = true;
    const { status, answer } = await send({});
    expect(status).toBe(500);
    expect(answer.error).toBe('the row was not stored');
    expect(readdirSync(inHome('Overdeck'))).toEqual([]);
  });

  it('takes the folder away when the files cannot move', async () => {
    const attachments = draft('aa6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b.png');
    chmodSync(join(STATE, 'conversation-attachments'), 0o500);
    try {
      const { status } = await send({ draftId: DRAFT_ID, attachments });
      expect(status).toBe(500);
      expect(readdirSync(inHome('Overdeck'))).toEqual([]);
      expect(listConversations()).toEqual([]);
    } finally {
      chmodSync(join(STATE, 'conversation-attachments'), 0o700);
    }
  });

  it('fails, and never starts in the home folder, when no folder can be made', async () => {
    chmodSync(HOME, 0o500);
    try {
      const { status } = await send({});
      expect(status).toBe(500);
      expect(listConversations()).toEqual([]);
      expect(started).toEqual([]);
    } finally {
      chmodSync(HOME, 0o700);
    }
  });
});

describe('a message of a project', () => {
  it('starts in the project and makes no folder', async () => {
    mkdirSync(inHome('shop'));
    mkdirSync(STATE, { recursive: true });
    writeFileSync(join(STATE, 'projects.yaml'), `projects:\n  shop:\n    name: Shop\n    path: ${inHome('shop')}\n`);

    const { status, answer } = await send({ projectKey: 'shop' });

    expect(status).toBe(201);
    expect(answer.cwd).toBe(inHome('shop'));
    expect(readdirSync(HOME)).toEqual(['shop']);
  });
});
