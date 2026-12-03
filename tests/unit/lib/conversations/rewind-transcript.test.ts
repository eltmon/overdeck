import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  copyClaudeSessionBefore,
  copyPiSessionBefore,
  RewindCutNotFoundError,
} from '../../../../src/lib/conversations/rewind-transcript.js';
import { sanitizeEntryForPlainFork } from '../../../../src/lib/conversations/session-fork.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-rewind-transcript-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function jsonl(entries: readonly unknown[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

const claudeEntries = [
  { type: 'system', subtype: 'init', uuid: 's0' },
  { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'first' } },
  {
    type: 'assistant',
    uuid: 'a1',
    parentUuid: 'u1',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text: 'answer one' }] },
  },
  { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: 'second' } },
  { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'answer two' }] } },
];

describe('copyClaudeSessionBefore (PAN-5852 D-8)', () => {
  it('writes exactly the sanitized lines before the cut and leaves the source unchanged', async () => {
    const src = join(dir, 'src.jsonl');
    const dest = join(dir, 'dest.jsonl');
    writeFileSync(src, jsonl(claudeEntries));
    const before = sha256(src);

    const result = await copyClaudeSessionBefore(src, dest, 'u2');

    expect(sha256(src)).toBe(before);
    const expected = claudeEntries.slice(0, 3).map((entry) => JSON.stringify(sanitizeEntryForPlainFork(entry)));
    expect(readFileSync(dest, 'utf-8')).toBe(`${expected.join('\n')}\n`);
    expect(readFileSync(dest, 'utf-8')).toContain('[Thinking]\\nhmm');
    expect(result).toEqual({ keptConversational: 2 });
  });

  it('keeps no conversational entry when the cut is the first user message', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, jsonl(claudeEntries));
    const result = await copyClaudeSessionBefore(src, join(dir, 'dest.jsonl'), 'u1');
    expect(result).toEqual({ keptConversational: 0 });
  });

  it('refuses a cut that is not in the transcript and writes nothing', async () => {
    const src = join(dir, 'src.jsonl');
    const dest = join(dir, 'dest.jsonl');
    writeFileSync(src, jsonl(claudeEntries));
    await expect(copyClaudeSessionBefore(src, dest, 'missing')).rejects.toBeInstanceOf(RewindCutNotFoundError);
    expect(readdirSync(dir)).toEqual(['src.jsonl']);
  });
});

const piHeader = { type: 'session', version: 3, id: 'old-session-id', timestamp: '2026-11-14T03:59:10.465Z', cwd: '/work' };
const piEntries = [
  { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-11-14T03:59:11.474Z', provider: 'p', modelId: 'x' },
  { type: 'message', id: 'pu1', parentId: 'm1', timestamp: '2026-11-14T04:00:00.000Z', message: { role: 'user', content: 'first' } },
  { type: 'message', id: 'pa1', parentId: 'pu1', timestamp: '2026-11-14T04:00:01.000Z', message: { role: 'assistant', content: 'one' } },
  { type: 'message', id: 'pu2', parentId: 'pa1', timestamp: '2026-11-14T04:00:02.000Z', message: { role: 'user', content: 'second' } },
  { type: 'message', id: 'pa2', parentId: 'pu2', timestamp: '2026-11-14T04:00:03.000Z', message: { role: 'assistant', content: 'two' } },
];

describe('copyPiSessionBefore (PAN-5852 D-9)', () => {
  it('writes a new header id and every entry before the cut, named <stamp>_<newId>.jsonl', async () => {
    const src = join(dir, '2026-11-14T03-59-10-465Z_old-session-id.jsonl');
    writeFileSync(src, jsonl([piHeader, ...piEntries]));
    const before = sha256(src);
    const destDir = join(dir, 'sessions');

    const result = await copyPiSessionBefore(src, destDir, 'pu2');

    expect(sha256(src)).toBe(before);
    expect(result.sessionId).not.toBe('old-session-id');
    expect(basename(result.sessionFile)).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z_${result.sessionId}\\.jsonl$`));
    const lines = readFileSync(result.sessionFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: 'session', version: 3, id: result.sessionId, cwd: '/work' });
    expect(lines[0]!['timestamp']).not.toBe(piHeader.timestamp);
    expect(lines.slice(1)).toEqual(piEntries.slice(0, 3));
    expect(result.keptConversational).toBe(2);
  });

  it('copies every entry when there is no cut', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, jsonl([piHeader, ...piEntries]));
    const result = await copyPiSessionBefore(src, join(dir, 'sessions'), null);
    const lines = readFileSync(result.sessionFile, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1 + piEntries.length);
    expect(result.keptConversational).toBe(4);
  });

  it('refuses a cut that is not in the transcript', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, jsonl([piHeader, ...piEntries]));
    await expect(copyPiSessionBefore(src, join(dir, 'sessions'), 'missing')).rejects.toBeInstanceOf(RewindCutNotFoundError);
  });
});
