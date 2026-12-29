/**
 * PAN-7121 WI-3 (FR-6, FR-7, D9–D11, NFR-1): a failed handoff that started
 * nothing leaves no row; anything that ran, wrote or points at it keeps the row.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';
import { eventually } from '../../../../tests/helpers/eventually.js';

const liveness = vi.hoisted(() => ({ conversationSessionAlive: vi.fn(async () => false) }));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  conversationSessionAlive: liveness.conversationSessionAlive,
}));
vi.mock('../conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-runtime.js')>()),
  stopConversationRuntime: vi.fn(async () => {}),
  resolveAllowedHarness: vi.fn(async () => 'claude-code'),
  spawnConversationSession: vi.fn(async () => {}),
  isInsideGitWorkTree: vi.fn(async () => true),
}));
vi.mock('../../conversations/summary-fork.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../conversations/summary-fork.js')>()),
  reserveSummaryForkSession: vi.fn(async () => ({ sessionId: `fork-${Math.random().toString(36).slice(2)}` })),
  authorHandoffExternal: vi.fn(),
  generateSummaryForFork: vi.fn(async () => 'a summary'),
}));

const { discardFailedHandoff } = await import('../handoff-discard.js');
const forksModule = await import('../conversation-forks.js');
const { handleConversationSummaryFork, __setForkPipelineRuntimeOverridesForTest, __resetForkPipelineRuntimeOverridesForTest } = forksModule;
const { getConversationRead } = await import('../conversation-reads.js');
const { stopConversationRuntime } = await import('../conversation-runtime.js');
const { authorHandoffExternal } = await import('../../conversations/summary-fork.js');
const { sessionFilePath } = await import('../../runtimes/storage/claude-code.js');
const { holdKickoff } = await import('../conversation-kickoff-store.js');
const { getOverdeckDatabase } = await import('../infra.js');
const {
  createConversation, getConversationByName, listConversations, recordConversationHandoff,
} = await import('../conversations.js');

let testHome: string;
let originalHome: string | undefined;
let cwd: string;

const readDeps = { resolveSessionFile: async () => null, tmuxSessionExists: async () => false };

function transcript(sessionId: string, text: string): string {
  const file = sessionFilePath(cwd, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd, claudeSessionId: `${name}-session`, harness: 'claude-code', ...extra });
}

/** A source with an earlier handoff target, and a new handoff row the source now points at. */
function handoffPair(docPath = join(testHome, 'handoffs', 'doc.md')) {
  transcript('source-session', '{"type":"prompt"}\n');
  seed('source', { model: 'claude-opus-5-5' });
  seed('earlier');
  recordConversationHandoff('source', 'earlier', join(testHome, 'handoffs', 'earlier.md'));
  const source = getConversationByName('source')!;
  seed('successor', { parentName: 'source' });
  mkdirSync(dirname(docPath), { recursive: true });
  writeFileSync(docPath, '## Handoff\n');
  recordConversationHandoff('source', 'successor', docPath);
  return { source, docPath };
}

async function readBody(response: HttpServerResponse.HttpServerResponse): Promise<Record<string, unknown>> {
  return JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown>;
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-7121-discard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  cwd = join(testHome, 'project');
  mkdirSync(cwd, { recursive: true });
  liveness.conversationSessionAlive.mockReset();
  liveness.conversationSessionAlive.mockResolvedValue(false);
  vi.mocked(stopConversationRuntime).mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('discardFailedHandoff', () => {
  it('removes an empty row, restores the source link, keeps the document and answers 410 by name and id', async () => {
    const { source, docPath } = handoffPair();
    const successor = getConversationByName('successor')!;
    const earlier = getConversationByName('earlier')!;

    const removed = await discardFailedHandoff({ name: 'successor', source, error: new Error('spawn failed') });

    expect(removed).toBe(true);
    expect(stopConversationRuntime).toHaveBeenCalledTimes(1);
    expect(getConversationByName('successor')).toBeNull();
    expect(getConversationByName('source')?.handoffTargetConvId).toBe(earlier.id);
    expect(existsSync(docPath)).toBe(true);
    for (const key of ['successor', String(successor.id)]) {
      const read = await getConversationRead(key, readDeps);
      expect(read.status).toBe(410);
      expect(read.body).toEqual({ error: `spawn failed The handoff document was kept: ${docPath}`, code: 'handoff-failed' });
    }
  });

  it('a reused numeric id answers the new conversation', async () => {
    const { source } = handoffPair();
    const oldId = getConversationByName('successor')!.id;
    expect(await discardFailedHandoff({ name: 'successor', source, error: new Error('spawn failed') })).toBe(true);
    const next = seed('next-conv');
    expect(next.id).toBe(oldId);
    const read = await getConversationRead(String(oldId), readDeps);
    expect(read.status).not.toBe(410);
    expect((read.body as { name?: string }).name).toBe('next-conv');
  });

  it('restores a null earlier link as NULL', async () => {
    transcript('source-session', '{"type":"prompt"}\n');
    seed('source');
    const source = getConversationByName('source')!;
    seed('successor');
    recordConversationHandoff('source', 'successor', join(testHome, 'doc.md'));
    expect(await discardFailedHandoff({ name: 'successor', source, error: 'boom' })).toBe(true);
    expect(getConversationByName('source')?.handoffTargetConvId).toBeNull();
  });

  const kept: Array<[string, () => void]> = [
    ['a live session', () => { liveness.conversationSessionAlive.mockResolvedValue(true); }],
    ['a non-empty transcript', () => { transcript('successor-session', '{"type":"assistant"}\n'); }],
    ['a held kickoff', () => { holdKickoff('successor', '## Handoff'); }],
    ['a linked child conversation', () => { seed('child', { parentName: 'successor' }); }],
    ['a scheduled message', () => {
      const id = (getOverdeckDatabase().prepare('SELECT id FROM conversations WHERE name = ?').get('successor') as { id: string }).id;
      getOverdeckDatabase().prepare(`INSERT INTO conversation_scheduled_messages (conversation_id, text, status, not_before, created_at, updated_at)
        VALUES (?, 'later', 'pending', 0, 0, 0)`).run(id);
    }],
    ['a liveness check that throws', () => { liveness.conversationSessionAlive.mockRejectedValue(new Error('herdr down')); }],
  ];

  it.each(kept)('keeps the row for %s', async (_label, arrange) => {
    const { source } = handoffPair();
    const successor = getConversationByName('successor')!;
    arrange();
    expect(await discardFailedHandoff({ name: 'successor', source, error: new Error('spawn failed') })).toBe(false);
    expect(getConversationByName('successor')).not.toBeNull();
    expect(getConversationByName('source')?.handoffTargetConvId).toBe(successor.id);
  });
});

describe('the fork route on a failed spawn', () => {
  beforeEach(() => {
    transcript('source-session', '{"type":"prompt"}\n');
    seed('source', { model: 'claude-opus-5-5' });
    vi.spyOn(forksModule, 'ensureForkSessionReady').mockRejectedValue(new Error('Timed out waiting for tmux session'));
  });

  it('removes the handoff row and keeps the handoff document', async () => {
    const docPath = join(testHome, 'handoffs', 'route-doc.md');
    mkdirSync(dirname(docPath), { recursive: true });
    writeFileSync(docPath, '## Handoff\n');
    vi.mocked(authorHandoffExternal).mockResolvedValue({ docPath, docText: '## Handoff\n' });
    const before = listConversations().length;

    const response = await handleConversationSummaryFork('source', { forkMode: 'handoff', handoffAuthorModel: 'claude-sonnet-5-5', focus: 'carry on' });
    expect(response.status).toBe(200);
    const name = ((await readBody(response))['conversation'] as { name: string }).name;

    await eventually(() => expect(getConversationByName(name)).toBeNull());
    expect(listConversations().length).toBe(before);
    expect(existsSync(docPath)).toBe(true);
    const read = await getConversationRead(name, readDeps);
    expect(read.status).toBe(410);
    expect((read.body as { error: string }).error).toContain('Timed out waiting for tmux session');
  });

  it('keeps a failed summary fork row, marked failed', async () => {
    const response = await handleConversationSummaryFork('source', { forkMode: 'summary' });
    expect(response.status).toBe(200);
    const name = ((await readBody(response))['conversation'] as { name: string }).name;

    await eventually(() => expect(getConversationByName(name)?.forkStatus).toBe('failed'));
    expect(stopConversationRuntime).not.toHaveBeenCalled();
  });
});

describe('the fork route when the new session ends at its start (PAN-7976)', () => {
  let docPath: string;

  beforeEach(() => {
    transcript('source-session', '{"type":"prompt"}\n');
    seed('source', { model: 'claude-opus-5-5' });
    docPath = join(testHome, 'handoffs', 'early-end.md');
    mkdirSync(dirname(docPath), { recursive: true });
    writeFileSync(docPath, '## Handoff\n');
    vi.mocked(authorHandoffExternal).mockResolvedValue({ docPath, docText: '## Handoff\n' });
  });

  afterEach(() => {
    __resetForkPipelineRuntimeOverridesForTest();
  });

  function runtime(harnessAlive: boolean, waitError?: Error): void {
    __setForkPipelineRuntimeOverridesForTest({
      sessionExists: async () => false,
      isHarnessProcessAlive: async () => harnessAlive,
      spawnConversationSession: async () => {},
      waitForTmuxSession: async () => { if (waitError) throw waitError; },
    });
  }

  async function startHandoff(): Promise<string> {
    const response = await handleConversationSummaryFork('source', { forkMode: 'handoff', handoffAuthorModel: 'claude-sonnet-5-5', focus: 'carry on' });
    expect(response.status).toBe(200);
    return ((await readBody(response))['conversation'] as { name: string }).name;
  }

  async function expectRemovedWithBrief(name: string, cause: string): Promise<void> {
    await eventually(() => expect(getConversationByName(name)).toBeNull());
    const read = await getConversationRead(name, readDeps);
    expect(read.status).toBe(410);
    expect((read.body as { error: string }).error)
      .toBe(`The new session in ${cwd} ended at its start.${cause} The handoff document was kept: ${docPath}`);
    expect(existsSync(docPath)).toBe(true);
  }

  /** The successor writes a transcript, so its row is kept. */
  function deliversThenWritesTranscript(): void {
    vi.spyOn(forksModule, 'injectForkSummary').mockImplementation(async (conv) => {
      transcript(conv.claudeSessionId!, '{"type":"assistant"}\n');
      return 'submitted';
    });
  }

  it('says the session ended when it never came up', async () => {
    runtime(false, new Error('Timed out waiting for tmux session'));

    await expectRemovedWithBrief(await startHandoff(), ' Timed out waiting for tmux session');
  });

  it('says the session ended when it died before the first message', async () => {
    runtime(false);
    vi.spyOn(forksModule, 'injectForkSummary').mockRejectedValue(new Error('not delivered'));

    await expectRemovedWithBrief(await startHandoff(), ' not delivered');
  });

  it('keeps the delivery error when the session is still alive', async () => {
    runtime(true);
    vi.spyOn(forksModule, 'injectForkSummary').mockRejectedValue(new Error('not delivered'));

    const name = await startHandoff();

    await eventually(() => expect(getConversationByName(name)).toBeNull());
    expect((await getConversationRead(name, readDeps)).body).toMatchObject({ error: `not delivered The handoff document was kept: ${docPath}` });
  });

  it('fails a handoff whose session died after the first message', async () => {
    runtime(false);
    deliversThenWritesTranscript();

    const name = await startHandoff();

    await eventually(() => expect(getConversationByName(name)?.forkStatus).toBe('failed'));
    expect(getConversationByName(name)?.forkError).toContain(`The new session in ${cwd} ended at its start.`);
  });

  it('names the brief on a kept row', async () => {
    runtime(false);
    deliversThenWritesTranscript();

    const name = await startHandoff();

    await eventually(() => expect(getConversationByName(name)?.forkStatus).toBe('failed'));
    expect(getConversationByName(name)?.forkError?.endsWith(` The handoff document was kept: ${docPath}`)).toBe(true);
  });
});
