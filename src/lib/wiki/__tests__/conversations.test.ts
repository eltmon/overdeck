import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redactMock = vi.hoisted(() => ({ redactInChunks: vi.fn() }));
vi.mock('../redact.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../redact.js')>();
  redactMock.redactInChunks.mockImplementation(actual.redactInChunks);
  return { ...actual, redactInChunks: redactMock.redactInChunks };
});

import { findSecretMatches } from '../../secret-redaction.js';
import {
  assistantText,
  condenseSession,
  ingestConversations,
  operatorText,
  rankSessions,
  topicTerms,
} from '../conversations.js';

let projectsRoot: string;
let wikiDir: string;

beforeEach(async () => {
  projectsRoot = await mkdtemp(join(tmpdir(), 'wiki-conv-'));
  wikiDir = await mkdtemp(join(tmpdir(), 'wiki-conv-root-'));
  await writeFile(join(wikiDir, 'index.md'), '# Index\n', 'utf8');
  await writeFile(join(wikiDir, 'log.md'), '# Log\n', 'utf8');

  const actual = await vi.importActual<typeof import('../redact.js')>('../redact.js');
  redactMock.redactInChunks.mockImplementation(actual.redactInChunks);
});

afterEach(async () => {
  await rm(projectsRoot, { recursive: true, force: true });
  await rm(wikiDir, { recursive: true, force: true });
});

async function allMdFilesUnder(root: string, sub: string): Promise<string[]> {
  const dir = join(root, sub);
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(p);
    }
  }
  await walk(dir);
  return out;
}

async function writeSession(projectName: string, sessionId: string, entries: unknown[]): Promise<string> {
  const dir = join(projectsRoot, projectName);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  await writeFile(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return file;
}

describe('topicTerms', () => {
  it('topicTerms keeps a quoted phrase together', () => {
    expect(topicTerms('reading path "wiki toc" navigation')).toEqual(['reading', 'path', 'wiki toc', 'navigation']);
  });
});

describe('operatorText', () => {
  it('accepts a typed message and rejects tool results, meta lines, sidechains and injected blocks', () => {
    const base = { type: 'user', timestamp: '2026-01-01T00:00:00Z' };

    expect(operatorText({ ...base, message: { content: [{ type: 'tool_result', content: 'x' }] } })).toBeNull();
    expect(operatorText({ ...base, isMeta: true, message: { content: 'hello' } })).toBeNull();
    expect(operatorText({ ...base, isSidechain: true, message: { content: 'hello' } })).toBeNull();
    expect(operatorText({ ...base, isCompactSummary: true, message: { content: 'hello' } })).toBeNull();
    expect(operatorText({ ...base, origin: { kind: 'task-notification' }, message: { content: 'hello' } })).toBeNull();
    expect(operatorText({ ...base, message: { content: '<system-reminder>hello</system-reminder>' } })).toBeNull();
    expect(
      operatorText({ ...base, message: { content: 'This session is being continued from a previous one' } }),
    ).toBeNull();
    expect(operatorText({ ...base, message: { content: 'Base directory for this skill: /tmp' } })).toBeNull();
    expect(operatorText({ ...base, origin: { kind: 'human' }, message: { content: 'hello there' } })).toBe('hello there');
  });
});

describe('assistantText', () => {
  it('keeps text blocks and drops tool_use and thinking', () => {
    const entry = {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'secret reasoning' },
          { type: 'text', text: 'Hello there.' },
          { type: 'tool_use', name: 'Bash', input: {} },
          { type: 'text', text: 'More prose.' },
        ],
      },
    };

    expect(assistantText(entry)).toBe('Hello there.\nMore prose.');
    expect(assistantText({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })).toBeNull();
  });
});

describe('rankSessions', () => {
  it('skips a compaction summary and a non-human origin', async () => {
    await writeSession('proj', 'session-a', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', isCompactSummary: true, message: { content: 'topic topic topic' } },
      { type: 'user', timestamp: '2026-01-02T00:00:00Z', origin: { kind: 'task-notification' }, message: { content: 'topic topic' } },
    ]);

    const results = await rankSessions({ topic: 'topic', projectsRoot });

    expect(results).toEqual([]);
  });

  it('counts only operator mentions', async () => {
    await writeSession('proj', 'session-a', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic topic topic' } },
    ]);
    await writeSession('proj', 'session-b', [
      { type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content: [{ type: 'text', text: 'topic '.repeat(10) }] } },
    ]);

    const results = await rankSessions({ topic: 'topic', projectsRoot });

    expect(results).toHaveLength(1);
    expect(results[0].sessionId).toBe('session-a');
    expect(results[0].score).toBe(3);
  });

  it('orders by score then recency and honours since', async () => {
    await writeSession('proj', 'low-score', [
      { type: 'user', timestamp: '2026-03-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic' } },
    ]);
    await writeSession('proj', 'high-score-old', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic topic topic' } },
    ]);
    await writeSession('proj', 'high-score-new', [
      { type: 'user', timestamp: '2026-02-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic topic topic' } },
    ]);

    const results = await rankSessions({ topic: 'topic', projectsRoot });
    expect(results.map((r) => r.sessionId)).toEqual(['high-score-new', 'high-score-old', 'low-score']);

    const sinceResults = await rankSessions({ topic: 'topic', projectsRoot, since: '2026-01-15' });
    expect(sinceResults.map((r) => r.sessionId)).toEqual(['high-score-new', 'low-score']);
  });
});

describe('condenseSession', () => {
  it('contains operator and assistant prose and no tool output', async () => {
    const file = await writeSession('proj', 'session-c', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'Please look into the topic.' } },
      { type: 'user', timestamp: '2026-01-01T00:01:00Z', message: { content: [{ type: 'tool_result', content: 'TOOL-OUTPUT-MARKER' }] } },
      { type: 'assistant', timestamp: '2026-01-01T00:02:00Z', message: { content: [{ type: 'text', text: 'Here is what I found.' }] } },
    ]);

    const condensed = await condenseSession(file);

    expect(condensed).toContain('Please look into the topic.');
    expect(condensed).toContain('Here is what I found.');
    expect(condensed).not.toContain('TOOL-OUTPUT-MARKER');
  });

  it('redacts assistant text before capping its length', async () => {
    // Capping first could cut a token in half, below its pattern's minimum
    // length, leaving a raw partial token in the output unredacted.
    const fakeToken = ['gh', 'p_', 'A'.repeat(36)].join('');
    const longText = `${'z'.repeat(3_990)}${fakeToken}${'z'.repeat(100)}`;
    const file = await writeSession('proj', 'session-cap', [
      { type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content: [{ type: 'text', text: longText }] } },
    ]);

    const condensed = await condenseSession(file);

    expect(condensed).not.toContain(fakeToken.slice(0, 10));
    expect(condensed).not.toContain(fakeToken);
  });
});

describe('ingestConversations', () => {
  it('ingest redacts a seeded key', async () => {
    const fakeKey = ['sk', 'ant', 'k'.repeat(24)].join('-');
    await writeSession('proj', 'session-key', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: `topic here is a key ${fakeKey}` } },
    ]);

    const result = await ingestConversations(wikiDir, { topic: 'topic', projectsRoot });

    expect(result.written).toHaveLength(1);
    const text = await readFile(join(wikiDir, result.written[0]), 'utf8');
    expect(text).not.toContain(fakeKey);

    const files = [...(await allMdFilesUnder(wikiDir, 'raw')), ...(await allMdFilesUnder(wikiDir, 'wiki'))];
    for (const file of files) {
      const content = await readFile(file, 'utf8');
      expect(findSecretMatches(content)).toEqual([]);
    }
  });

  it('ingest refuses a session that still matches after redaction', async () => {
    const fakeKey = ['sk', 'ant', 'k'.repeat(24)].join('-');
    await writeSession('proj', 'session-refuse', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: `topic key ${fakeKey}` } },
    ]);

    redactMock.redactInChunks.mockImplementation((t: string) => t);

    const result = await ingestConversations(wikiDir, { topic: 'topic', projectsRoot });

    expect(result.refused).toHaveLength(1);
    expect(result.refused[0].pattern).toBe('api-key');
    expect(result.written).toEqual([]);
  });

  it('falls back to undated for a session with an invalid timestamp instead of trusting it in the path', async () => {
    await writeSession('proj', 'session-bad-ts', [
      { type: 'user', timestamp: '../../../evil', origin: { kind: 'human' }, message: { content: 'topic message' } },
    ]);

    const result = await ingestConversations(wikiDir, { topic: 'topic', projectsRoot });

    expect(result.written).toHaveLength(1);
    expect(result.written[0]).toMatch(/^raw\/conversations\/undated-/);
  });

  it('dryRun writes nothing', async () => {
    await writeSession('proj', 'session-dry', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic message' } },
    ]);

    const result = await ingestConversations(wikiDir, { topic: 'topic', projectsRoot, dryRun: true });

    expect(result.written).toEqual([]);
    const rawEntries = await readdir(join(wikiDir, 'raw')).catch(() => null);
    expect(rawEntries).toBeNull();
  });

  it('ingest never modifies a transcript', async () => {
    const file = await writeSession('proj', 'session-untouched', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic message' } },
    ]);
    const before = await readFile(file);
    const statBefore = await stat(file);

    await ingestConversations(wikiDir, { topic: 'topic', projectsRoot });

    const after = await readFile(file);
    const statAfter = await stat(file);
    expect(after.equals(before)).toBe(true);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });
});
