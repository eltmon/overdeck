import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assistantText, operatorText, rankSessions, topicTerms } from '../conversations.js';

let projectsRoot: string;

beforeEach(async () => {
  projectsRoot = await mkdtemp(join(tmpdir(), 'wiki-conv-'));
});

afterEach(async () => {
  await rm(projectsRoot, { recursive: true, force: true });
});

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
