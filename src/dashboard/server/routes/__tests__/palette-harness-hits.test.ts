/**
 * PAN-2649: a transcript of any harness, from the index to the hit and to the read
 * messages, with a real conversation table and a real index in a temp home.
 */
import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HarnessTranscriptKind, RuntimeName } from '@overdeck/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ConversationEmbeddingProvider } from '../../../../lib/conversation-search/embedding-provider.js';

// The database module reads OVERDECK_HOME when it loads, so the home exists before the imports.
const home = vi.hoisted(() => {
  const dir = process.getBuiltinModule('node:fs').mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/pan-harness-hits-`);
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = `${dir}/.overdeck`;
  return dir;
});

const provider: ConversationEmbeddingProvider = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  enabled: true,
  estimateCost: () => { throw new Error('unused'); },
  embed: async (texts) => ({ embeddings: texts.map(() => new Float32Array(1536).fill(0.1)), model: 'text-embedding-3-small' }),
};

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsSync: () => [{ key: 'example-key', config: { name: 'Example', path: '/home/someone/Projects/example' } }],
}));
vi.mock('../../../../lib/memory/fts-db.js', () => ({ runMemoryFtsStatement: async () => [] }));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  getConversationSearchConfig: () => ({ enabled: true, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: `${home}/embeddings.db` }),
}));
vi.mock('../../../../lib/conversation-search/embedding-provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/conversation-search/embedding-provider.js')>()),
  createConversationEmbeddingProvider: () => provider,
}));

/** While on, the check of which transcripts still exist never answers. */
const liveFilter = vi.hoisted(() => ({ hangs: false }));
vi.mock('../../services/dashboard-db-task.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/dashboard-db-task.js')>();
  const runDashboardDbJob: typeof actual.runDashboardDbJob = (operation, payload, timeoutMs, options) =>
    liveFilter.hangs && operation === 'filterLiveConversationSessions'
      ? new Promise((_, reject) => { options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)); })
      : actual.runDashboardDbJob(operation, payload, timeoutMs, options);
  return { ...actual, runDashboardDbJob };
});

import { FIXTURE_CWD, fixtureUuid, TRANSCRIPT_FIXTURES, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { getConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { indexConversationFile } from '../../../../lib/conversation-search/indexer.js';
import { sessionIdFromPath } from '../../../../lib/conversation-search/transcript-paths.js';
import { getConversationMessageLocator, getConversationMessagesRead, resolveSessionFile } from '../../../../lib/overdeck/conversation-reads.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { PRIME_AGENT_SESSION_FILE_POINTER } from '../../../../lib/runtimes/storage/prime-agent.js';
import { closeConversationSearchService } from '../../services/conversation-search-service.js';
import { runPaletteSearch } from '../palette.js';

const HARNESSES: Array<[RuntimeName, Exclude<HarnessTranscriptKind, 'claude-jsonl'>]> = [
  ['codex', 'codex-rollout-jsonl'], ['pi', 'ohmypi-jsonl'], ['ohmypi', 'ohmypi-jsonl'], ['acp', 'acp-jsonl'], ['opencode', 'acp-jsonl'],
  ['grok', 'acp-jsonl'], ['antigravity', 'acp-jsonl'], ['kimi-code', 'kimi-wire-jsonl'], ['muse', 'muse-jsonl'], ['prime-agent', 'prime-agent-jsonl'],
];
const WORKER_FOLDER = 'worker-codex-1';
let workerTranscript: string;

async function index(filePath: string): Promise<void> {
  expect((await indexConversationFile({ filePath, config: getConversationSearchConfig(), provider })).errors).toEqual([]);
}

/** One word that no other transcript has. */
const wordOf = (name: string): string => `needle${name.replace(/[^a-z]/g, '')}`;

beforeAll(async () => {
  for (const [harness, kind] of HARNESSES) {
    const folder = `conv-${harness}`;
    createConversation({
      name: `talk-${harness}`, tmuxSession: folder, cwd: FIXTURE_CWD, harness, model: `model-of-${harness}`, title: `Talk with ${harness}`,
      projectKey: 'example-key', claudeSessionId: `native-id-${harness}`, startOrigin: { startedBy: 'operator' },
    });
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    const path = writeTranscript(kind, home, folder, user('An earlier question') + answer('An earlier answer') + user(`Please find ${wordOf(harness)} commonword`));
    await index(path);
    if (harness === 'prime-agent') writeFileSync(join(home, '.overdeck', 'agents', folder, PRIME_AGENT_SESSION_FILE_POINTER), path);
  }
  getOverdeckDatabase().prepare('UPDATE conversations SET archived_at = 1 WHERE name = ?').run('talk-muse');
  workerTranscript = writeTranscript('codex-rollout-jsonl', home, WORKER_FOLDER, TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].answer('The needleworker commonword is here'));
  await index(workerTranscript);
}, 30_000);

afterAll(() => {
  closeConversationSearchService();
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
});

const textHits = async (query: string, limit = 50) => (await runPaletteSearch(query, limit)).conversations.filter((hit) => hit.displayContent.includes(query));

describe('a hit names its conversation (PAN-2649 FR-5)', () => {
  it.each(HARNESSES)('%s', async (harness) => {
    const hits = await textHits(wordOf(harness));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      conversationId: `talk-${harness}`,
      title: `Talk with ${harness}`,
      projectKey: 'Example',
      projectRegistrationKey: 'example-key',
      archived: harness === 'muse',
      startedBy: 'operator',
      harness,
      model: `model-of-${harness}`,
    });
    expect(hits[0]!.sessionId).not.toBe(`native-id-${harness}`);
  });

  it('a session without a conversation keeps its id, the project of its folder and the harness of its path', async () => {
    const [hit] = await textHits('needleworker');
    expect(hit).toMatchObject({
      conversationId: sessionIdFromPath(workerTranscript), title: null, projectKey: 'Example', startedBy: 'agent', harness: 'codex', model: null,
    });
  });
});

describe('the session of a managed bot (PAN-8188)', () => {
  it('is in no search result, and neither is one that the caller may not open', async () => {
    createConversation({ name: 'mbot-1', tmuxSession: 'conv-mbot-1', cwd: FIXTURE_CWD, harness: 'codex', model: 'm', title: 'Needlebotchat', claudeSessionId: 'native-id-mbot' });
    const { answer } = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'];
    await index(writeTranscript('codex-rollout-jsonl', home, 'conv-mbot-1', answer('The needlebotchat commonword')));
    const names = async (...hidden: [((name: string) => boolean)?]) => (await runPaletteSearch('commonword', 50, undefined, 'relevance', 'all', ...hidden)).conversations.map(({ conversationId }) => conversationId);
    expect(await textHits('needlebotchat')).toEqual([]);
    expect(await names()).toContain('talk-codex');
    expect(await names()).not.toContain('mbot-1');
    expect(await names((name) => name === 'talk-codex')).not.toContain('talk-codex');
  });
});

describe('how many conversations match (PAN-2649 D-10)', () => {
  it('counts them after the origin filter and before the cut', async () => {
    const all = await runPaletteSearch('commonword', 3);
    expect(all.conversations).toHaveLength(3);
    expect(all).toMatchObject({ conversationsTotal: HARNESSES.length + 1, conversationsHasMore: true, conversationsTotalCapped: false });

    const mine = await runPaletteSearch('commonword', 50, undefined, 'relevance', 'mine');
    expect(mine).toMatchObject({ conversationsTotal: HARNESSES.length, conversationsHasMore: false });
  });
});

describe('opening a session without a conversation (PAN-2649 D-9)', () => {
  const deps = { resolveSessionFile: async () => null, shouldReportUnresolvedLiveSession: () => false };

  it('returns its messages', async () => {
    const { body, status } = await getConversationMessagesRead(sessionIdFromPath(workerTranscript), deps);
    expect(status).toBeUndefined();
    expect((body as { messages: Array<{ text: string }> }).messages.map((message) => message.text)).toEqual(['The needleworker commonword is here']);
  });

  it.each([
    ['an unknown id', 'rollout-2026-01-01T00-00-00-unknown'],
    ['a path', '/etc/passwd'],
    ['the path of an indexed transcript', () => workerTranscript],
    ['a path above the folder', `../${WORKER_FOLDER}`],
    ['the name of an agent', 'agent-pan-1'],
  ])('answers 404 for %s', async (_what, name) => {
    const { status } = await getConversationMessagesRead(typeof name === 'string' ? name : name(), deps);
    expect(status).toBe(404);
  });
});

describe('opening a hit at its message (PAN-2649 FR-6)', () => {
  const deps = { resolveSessionFile, shouldReportUnresolvedLiveSession: () => false };
  const locatorOf = async (query: string) => {
    const [hit] = await textHits(query);
    return (await getConversationMessageLocator(hit!.conversationId, hit!.byteOffset!, deps, undefined, hit!.sessionId));
  };

  it.each(HARNESSES)('%s: the locator names the shown message that has the text', async (harness) => {
    const { body } = await locatorOf(wordOf(harness));
    const shown = await getConversationMessagesRead(`talk-${harness}`, deps);
    const { messages } = shown.body as { messages: Array<{ id: string; text: string }> };
    expect(messages.find(({ id }) => id === (body as { messageId: string }).messageId)?.text).toBe(`Please find ${wordOf(harness)} commonword`);
  });

  it('a session without a conversation', async () => {
    expect((await locatorOf('needleworker')).body).toMatchObject({ messageId: expect.stringMatching(/^codex-agent-@\d+$/) });
  });

  it('says so when the conversation now shows a later transcript', async () => {
    const [hit] = await textHits(wordOf('codex'));
    const later = join(dirname(TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].path(home, 'conv-codex')), `rollout-2026-12-29T23-00-00-${fixtureUuid('later')}.jsonl`);
    writeFileSync(later, TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].head);
    utimesSync(later, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const { body, status } = await getConversationMessageLocator('talk-codex', hit!.byteOffset!, deps, undefined, hit!.sessionId);
    expect(status).toBeUndefined();
    expect(body).toEqual({ messageId: null, reason: 'other-transcript' });
  });

  it('says so when the hit is no longer in the index, so the conversation still opens', async () => {
    const answer = await getConversationMessageLocator('talk-kimi-code', 0, deps, undefined, 'session_gone');
    expect(answer).toEqual({ body: { messageId: null, reason: 'not-shown' } });
  });

  it('answers as before without a session, for a Claude session and for an unknown conversation', async () => {
    const path = writeTranscript('claude-jsonl', home, 'claude', TRANSCRIPT_FIXTURES['claude-jsonl'].user('A question for Claude'));
    const id = sessionIdFromPath(path);
    createConversation({ name: 'talk-claude', tmuxSession: 'conv-claude', cwd: FIXTURE_CWD, harness: 'claude-code', claudeSessionId: id });
    const before = await getConversationMessageLocator('talk-claude', 0, deps);
    expect(before.body).toMatchObject({ messageId: expect.any(String), sequence: 0, byteOffset: 0 });
    expect(await getConversationMessageLocator('talk-claude', 0, deps, undefined, id)).toEqual(before);
    expect(await getConversationMessageLocator('talk-claude', 1_000_000, deps, undefined, id)).toEqual({ body: { error: 'Message not found for byteOffset' }, status: 404 });
    expect(await getConversationMessageLocator('nobody', 0, deps, undefined, 'x')).toMatchObject({ status: 404 });
  });
});

describe('a search that ran out of time', () => {
  it('does not call a session a Claude one because its id is a UUID', async () => {
    const path = writeTranscript('muse-jsonl', home, 'worker-muse', TRANSCRIPT_FIXTURES['muse-jsonl'].user('A lone needlemuseworker'));
    await index(path);
    expect((await textHits('needlemuseworker'))[0]).toMatchObject({ conversationId: sessionIdFromPath(path), harness: 'muse' });
    liveFilter.hangs = true;
    try {
      expect((await textHits('needlemuseworker'))[0]).toMatchObject({ conversationId: sessionIdFromPath(path), harness: null });
    } finally {
      liveFilter.hangs = false;
    }
  });
});
