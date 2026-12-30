/**
 * PAN-2649: a transcript of any harness, from the index to the hit and to the read
 * messages, with a real conversation table and a real index in a temp home.
 */
import { rmSync } from 'node:fs';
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

import { FIXTURE_CWD, TRANSCRIPT_FIXTURES, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { getConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { indexConversationFile } from '../../../../lib/conversation-search/indexer.js';
import { sessionIdFromPath } from '../../../../lib/conversation-search/transcript-paths.js';
import { getConversationMessagesRead } from '../../../../lib/overdeck/conversation-reads.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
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
    await index(writeTranscript(kind, home, folder, TRANSCRIPT_FIXTURES[kind].user(`Please find ${wordOf(harness)} commonword`)));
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
