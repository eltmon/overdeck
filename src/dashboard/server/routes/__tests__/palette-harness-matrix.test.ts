/**
 * PAN-2649: the guard that keeps every harness searchable. For each name in
 * KNOWN_HARNESSES a made-up transcript, in the folder layout of that harness, goes
 * through every step from the disk to the opened message, with real code for each.
 * A new harness fails here until it has a fixture, a source, a reader and a locator.
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getRuntimeBehavior, KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ConversationEmbeddingProvider } from '../../../../lib/conversation-search/embedding-provider.js';

// The database module reads OVERDECK_HOME when it loads, so the home exists before the imports.
const home = vi.hoisted(() => {
  const dir = process.getBuiltinModule('node:fs').mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/pan-harness-matrix-`);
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
  listProjectsSync: () => [],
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

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { FIXTURE_CWD, TRANSCRIPT_FIXTURES, type TranscriptFixture } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { getConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { indexConversationFile } from '../../../../lib/conversation-search/indexer.js';
import { sessionIdFromPath } from '../../../../lib/conversation-search/transcript-paths.js';
import { discoverTranscripts, transcriptWatchPlan } from '../../../../lib/conversation-search/transcript-sources.js';
import { getConversationMessageLocator, getConversationMessagesRead, resolveSessionFile } from '../../../../lib/overdeck/conversation-reads.js';
import { createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { PRIME_AGENT_SESSION_FILE_POINTER } from '../../../../lib/runtimes/storage/prime-agent.js';
import { ConversationDirectoryWatcher } from '../../services/conversation-directory-watcher.js';
import { closeConversationSearchService, searchConversationChunks } from '../../services/conversation-search-service.js';
import { runPaletteSearch } from '../palette.js';

const readDeps = { resolveSessionFile, shouldReportUnresolvedLiveSession: () => false };
const wordOf = (harness: string, part: string): string => `${part}${harness.replace(/[^a-z]/g, '')}`;

/** What the steps call; a test replaces one to see what a missing part looks like. */
const REAL = {
  fixture: (harness: string): TranscriptFixture | undefined =>
    KNOWN_HARNESSES.has(harness) ? TRANSCRIPT_FIXTURES[getRuntimeBehavior(harness as RuntimeName).transcriptKind] : undefined,
  discover: () => discoverTranscripts(),
  index: (filePath: string) => indexConversationFile({ filePath, config: getConversationSearchConfig(), provider }),
  locate: getConversationMessageLocator,
};

/** Takes one harness through every step; a failure starts with the harness and the step. */
async function checkHarness(harness: string, parts: Partial<typeof REAL> = {}, name: string = harness): Promise<void> {
  const { fixture: fixtureOf, discover, index, locate } = { ...REAL, ...parts };
  const step = async <T>(what: string, run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw new Error(`${harness}, step "${what}": ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const [middle, appended] = [wordOf(name, 'middle'), wordOf(name, 'appended')];
  const middleText = `Between other words stands ${middle} in this answer`;

  const { fixture, path } = await step('fixture', () => {
    const found = fixtureOf(harness);
    if (!found) throw new Error('no transcript fixture');
    const file = found.path(home, `conv-${name}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, found.head + found.user('The first question') + found.answer(middleText) + found.user('The last question'));
    return { fixture: found, path: file };
  });
  const sessionId = sessionIdFromPath(path);
  createConversation({
    name: `talk-${name}`, tmuxSession: `conv-${name}`, cwd: FIXTURE_CWD, harness: harness as RuntimeName, title: `Talk ${name}`,
    claudeSessionId: harness === 'claude-code' ? sessionId : `native-${name}`,
  });
  if (harness === 'prime-agent') writeFileSync(join(home, '.overdeck', 'agents', `conv-${name}`, PRIME_AGENT_SESSION_FILE_POINTER), path);

  await step('source', async () => {
    expect((await discover()).filter((transcript) => transcript.path === path)).toEqual([expect.objectContaining({ harness })]);
  });
  await step('reader', async () => {
    const result = await index(path);
    expect(result.errors).toEqual([]);
    expect(result.chunksIndexed).toBeGreaterThan(0);
  });
  await step('watcher', async () => {
    const changed: string[] = [];
    const watcher = new ConversationDirectoryWatcher(transcriptWatchPlan(), 20).on('change', (file) => { changed.push(file); });
    try {
      await watcher.ready;
      appendFileSync(path, fixture.user(`One more line with ${appended} in it`));
      await eventually(() => expect(changed).toContain(path));
    } finally {
      await watcher.close();
    }
    expect((await index(path)).errors).toEqual([]);
  });

  for (const [word, text] of [[middle, middleText], [appended, `One more line with ${appended} in it`]] as const) {
    const found = await step('search', async () => {
      const { hits } = await searchConversationChunks({ rawQuery: word, matchQuery: `"${word}"`, limit: 50 });
      // One id, whether the sweep or the watcher indexed the file, and its path on the hit.
      const matches = hits.filter((row) => row.text.includes(word));
      expect(matches.map((row) => [row.sessionId, row.filePath])).toEqual([[sessionId, path]]);
      return matches[0]!;
    });
    await step('conversation', async () => {
      const row = (await runPaletteSearch(word, 50)).conversations.find(({ conversationId }) => conversationId === `talk-${name}`);
      expect(row).toMatchObject({ sessionId, harness });
      // The row opens at its best match. A typed message always wins that; a word of an answer can lose to one (PAN-5850).
      if (word === appended) expect(row!.byteOffset).toBe(found.byteOffset);
    });
    await step('locator', async () => {
      const { body } = await locate(`talk-${name}`, found.byteOffset, readDeps, undefined, found.sessionId);
      const shown = await getConversationMessagesRead(`talk-${name}`, readDeps);
      const { messages } = shown.body as { messages: Array<{ id: string; text: string }> };
      expect(messages.find(({ id }) => id === (body as { messageId?: string }).messageId)?.text).toBe(text);
    });
  }
}

beforeAll(() => { mkdirSync(join(home, '.overdeck', 'agents'), { recursive: true }); });
afterAll(() => {
  closeConversationSearchService();
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
});

describe('every harness is searchable (PAN-2649)', () => {
  it.each([...KNOWN_HARNESSES])('%s', async (harness) => { await checkHarness(harness); }, 60_000);
});

describe('a harness with a part missing fails with its name and the step (PAN-2649)', () => {
  it.each<[string, string, string, Partial<typeof REAL>]>([
    ['fixture', 'new-harness', 'new-harness', {}],
    ['source', 'codex', 'nosource', { discover: async () => [] }],
    ['reader', 'muse', 'noreader', { index: async (path) => ({ ...(await REAL.index(path)), chunksIndexed: 0 }) }],
    ['locator', 'grok', 'nolocator', { locate: async () => ({ body: { messageId: null, reason: 'not-shown' } }) }],
  ])('%s', async (step, harness, name, parts) => {
    await expect(checkHarness(harness, parts, name)).rejects.toThrow(`${harness}, step "${step}": `);
  }, 60_000);
});
