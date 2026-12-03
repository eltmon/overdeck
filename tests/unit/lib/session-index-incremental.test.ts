/**
 * PAN-5812 WI-9: readSessionIndexFile parses only the bytes appended to
 * `sessions.json` since its last call, and its result always equals
 * parseSessionIndex + latestSessionResetTime of the whole file.
 *
 * `node:fs/promises` `open` is wrapped to count the bytes every
 * FileHandle.read asks for, and can be made to reject once.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ bytes: 0, failNextOpen: null as NodeJS.ErrnoException | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = async (...args: Parameters<typeof actual.open>) => {
    if (io.failNextOpen) {
      const error = io.failNextOpen;
      io.failNextOpen = null;
      throw error;
    }
    const handle = await actual.open(...args);
    const read = handle.read.bind(handle) as (...readArgs: unknown[]) => ReturnType<typeof handle.read>;
    (handle as { read: unknown }).read = (...readArgs: unknown[]) => {
      const length = readArgs[2];
      if (typeof length === 'number') io.bytes += length;
      return read(...readArgs);
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

import {
  __resetSessionIndexCacheForTests,
  latestSessionResetTime,
  parseSessionIndex,
  readSessionIndex,
  readSessionIndexFile,
} from '../../../src/lib/session-history.js';

let dir: string;
let savedHome: string | undefined;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomLine(next: () => number): string {
  const pick = next();
  const id = `s-${Math.floor(next() * 4)}`;
  if (pick < 0.4) return JSON.stringify({ sessionId: id, at: '2026-12-03T10:00:00Z', source: 'heartbeat-hook' });
  if (pick < 0.6) return JSON.stringify({ sessionId: id, at: '2026-12-03T10:00:01Z', source: 'launch', path: `/t/${id}-${Math.floor(next() * 3)}.jsonl` });
  if (pick < 0.67) return JSON.stringify({ reset: true, at: `2026-12-03T10:0${Math.floor(next() * 9)}:00Z` });
  if (pick < 0.72) return JSON.stringify({ reset: true });
  if (pick < 0.76) return JSON.stringify({ reset: true, at: 'not a date' });
  if (pick < 0.84) return '{"sessionId": "broken"';
  if (pick < 0.9) return '';
  if (pick < 0.94) return JSON.stringify({ sessionId: '   ', source: 'blank-id' });
  return `${JSON.stringify({ sessionId: id, source: 'crlf', model: 'm' })}\r`;
}

function expected(path: string) {
  const whole = readFileSync(path, 'utf8');
  return { entries: parseSessionIndex(whole), exists: true, resetAt: latestSessionResetTime(whole) };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5812-session-index-'));
  savedHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(dir, 'home');
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  __resetSessionIndexCacheForTests();
  io.bytes = 0;
  io.failNextOpen = null;
});

describe('readSessionIndexFile (PAN-5812)', () => {
  it('equals a whole-file parse after every append in 30 random sequences (ac1)', async () => {
    for (let seq = 0; seq < 30; seq += 1) {
      const next = rng(seq + 101);
      const path = join(dir, `seq-${seq}.json`);
      writeFileSync(path, '');
      expect(await readSessionIndexFile(path)).toEqual({ entries: [], exists: true, resetAt: null });
      for (let step = 0; step < 15; step += 1) {
        const lines = Array.from({ length: 1 + Math.floor(next() * 5) }, () => randomLine(next));
        // Sometimes leave the last line unterminated; the next append completes it.
        const terminate = next() < 0.8;
        appendFileSync(path, `${lines.join('\n')}${terminate ? '\n' : ''}`);
        expect(await readSessionIndexFile(path), `sequence ${seq} step ${step}`).toEqual(expected(path));
        if (!terminate) appendFileSync(path, '\n');
      }
    }
  });

  it('reads exactly the K appended bytes on the next call (ac2)', async () => {
    const path = join(dir, 'append.json');
    const base = Array.from({ length: 2_000 }, (_, i) => JSON.stringify({ sessionId: 's-1', at: `t${i}`, source: 'heartbeat-hook' })).join('\n');
    writeFileSync(path, `${base}\n`);
    await readSessionIndexFile(path);

    const appended = `${JSON.stringify({ sessionId: 's-2', at: 'later', source: 'launch', path: '/t/s-2.jsonl' })}\n`;
    appendFileSync(path, appended);
    io.bytes = 0;
    const result = await readSessionIndexFile(path);

    expect(io.bytes).toBe(Buffer.byteLength(appended));
    expect(result).toEqual(expected(path));

    io.bytes = 0;
    await readSessionIndexFile(path);
    expect(io.bytes).toBe(0);
  });

  it('parses a legacy JSON-array file like parseSessionIndex (ac3)', async () => {
    const path = join(dir, 'legacy.json');
    writeFileSync(path, `  ["old-1", "old-2", {"sessionId": "old-3", "source": "legacy"}]\n${JSON.stringify({ sessionId: 'new-1', source: 'launch' })}\n`);
    const result = await readSessionIndexFile(path);
    expect(result).toEqual(expected(path));
    expect(result.entries.map((e) => e.sessionId)).toEqual(['old-1', 'old-2', 'old-3', 'new-1']);

    appendFileSync(path, `${JSON.stringify({ sessionId: 'new-2', source: 'launch' })}\n`);
    expect(await readSessionIndexFile(path)).toEqual(expected(path));
  });

  it('reads a file replaced by a new inode in full (ac4)', async () => {
    const path = join(dir, 'replaced.json');
    writeFileSync(path, `${JSON.stringify({ sessionId: 'first', source: 'launch' })}\n`);
    await readSessionIndexFile(path);

    const replacement = join(dir, 'replacement.json');
    writeFileSync(replacement, `${JSON.stringify({ sessionId: 'second', source: 'launch' })}\n${JSON.stringify({ sessionId: 'third', source: 'launch' })}\n`);
    renameSync(replacement, path);

    const result = await readSessionIndexFile(path);
    expect(result.entries.map((e) => e.sessionId)).toEqual(['second', 'third']);
    expect(result).toEqual(expected(path));
  });

  it('reads an EMFILE failure as a missing index, then recovers on the next call (ac5)', async () => {
    const path = join(dir, 'emfile.json');
    writeFileSync(path, `${JSON.stringify({ sessionId: 'kept', source: 'launch' })}\n`);
    io.failNextOpen = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });

    expect(await readSessionIndexFile(path)).toEqual({ entries: [], exists: false, resetAt: null });
    expect(await readSessionIndexFile(path)).toEqual(expected(path));
  });

  it('reads a missing file as a missing index', async () => {
    expect(await readSessionIndexFile(join(dir, 'absent.json'))).toEqual({ entries: [], exists: false, resetAt: null });
  });

  it('hands each caller its own entry objects', async () => {
    const path = join(dir, 'copies.json');
    writeFileSync(path, `${JSON.stringify({ sessionId: 'mine', source: 'launch', path: '/t/a.jsonl' })}\n`);
    const first = await readSessionIndexFile(path);
    first.entries[0]!.path = '/mutated';
    first.entries.push({ sessionId: 'extra', at: '', source: 'x' });

    expect(await readSessionIndexFile(path)).toEqual(expected(path));
  });
});

describe('readSessionIndex (sync)', () => {
  function agentIndex(agentId: string): string {
    const agentDir = join(dir, 'home', 'agents', agentId);
    mkdirSync(agentDir, { recursive: true });
    return join(agentDir, 'sessions.json');
  }

  it('equals parseSessionIndex of the whole file after every random append (ac1)', () => {
    for (let seq = 0; seq < 10; seq += 1) {
      const next = rng(seq + 501);
      const agentId = `agent-sync-${seq}`;
      const path = agentIndex(agentId);
      writeFileSync(path, '');
      for (let step = 0; step < 15; step += 1) {
        const lines = Array.from({ length: 1 + Math.floor(next() * 5) }, () => randomLine(next));
        const terminate = next() < 0.8;
        appendFileSync(path, `${lines.join('\n')}${terminate ? '\n' : ''}`);
        expect(readSessionIndex(agentId), `sequence ${seq} step ${step}`).toEqual(parseSessionIndex(readFileSync(path, 'utf8')));
        if (!terminate) appendFileSync(path, '\n');
      }
    }
  });

  it('returns [] for an agent without an index', () => {
    expect(readSessionIndex('agent-sync-absent')).toEqual([]);
  });

  it('stays equal to a fresh parse when sync and async reads interleave on one file (ac2)', async () => {
    const next = rng(777);
    const agentId = 'agent-sync-interleaved';
    const path = agentIndex(agentId);
    writeFileSync(path, '');
    for (let step = 0; step < 40; step += 1) {
      const lines = Array.from({ length: 1 + Math.floor(next() * 3) }, () => randomLine(next));
      appendFileSync(path, `${lines.join('\n')}\n`);
      if (step % 2 === 0) {
        expect(readSessionIndex(agentId), `step ${step} sync`).toEqual(parseSessionIndex(readFileSync(path, 'utf8')));
        expect(await readSessionIndexFile(path), `step ${step} async`).toEqual(expected(path));
      } else {
        expect(await readSessionIndexFile(path), `step ${step} async`).toEqual(expected(path));
        expect(readSessionIndex(agentId), `step ${step} sync`).toEqual(parseSessionIndex(readFileSync(path, 'utf8')));
      }
    }
  });
});
