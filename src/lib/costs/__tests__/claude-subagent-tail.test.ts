import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../database/driver.js';
import { packageRoot } from '../../paths.js';
import {
  drainSubagentTranscript,
  isRequestRecorded,
  readSubagentOffsetMap,
  subagentOffsetMapPath,
  tailSubagentTranscripts,
  writeSubagentOffsetMap,
  type SubagentOffsetMap,
  type SubagentTailDeps,
} from '../claude-subagent-tail.js';

const SESSION = '12345678-90ab-cdef-1234-567890abcdef';

function emptyMap(): SubagentOffsetMap {
  return { version: 1, files: {} };
}

/** Collects delivered lines; accepts every line. */
function collector(): { lines: string[]; onLine: (line: string) => boolean } {
  const lines: string[] = [];
  return { lines, onLine: (line) => (lines.push(line), true) };
}

describe('claude-subagent-tail (PAN-6221 WI-2)', () => {
  let root: string;
  let sessionDir: string;
  let subagentsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-subagent-tail-'));
    sessionDir = join(root, SESSION);
    subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function transcript(name: string, content: string): string {
    const path = join(subagentsDir, name);
    writeFileSync(path, content);
    return path;
  }

  it('opens only the transcript that grew and delivers only its new lines', () => {
    const map = emptyMap();
    for (let i = 0; i < 200; i++) {
      const name = `agent-${String(i).padStart(3, '0')}.jsonl`;
      transcript(name, '{"n":1}\n');
      map.files[`subagents/${name}`] = { offset: 8 };
    }
    const grown = transcript('agent-grown.jsonl', '{"old":1}\n{"new":1}\n');
    map.files['subagents/agent-grown.jsonl'] = { offset: 10 };

    const opened: string[] = [];
    const deps: SubagentTailDeps = {
      openRead: (path) => {
        opened.push(path);
        const content = readFileSync(path);
        return { read: (buf, position) => content.copy(buf, 0, position, position + buf.length), close: () => {} };
      },
    };
    const { lines, onLine } = collector();

    const result = tailSubagentTranscripts(sessionDir, map, onLine, { deps });

    expect(opened).toEqual([grown]);
    expect(lines).toEqual(['{"new":1}']);
    expect(result.filesOpened).toBe(1);
    expect(result.changed).toBe(true);
    expect(result.map.files['subagents/agent-grown.jsonl']).toEqual({ offset: 20 });
  });

  it('defers a partial line until it ends, then delivers it once', () => {
    const path = transcript('agent-a.jsonl', '{"a":1}\n{"b":');
    const map = emptyMap();
    const { lines, onLine } = collector();

    tailSubagentTranscripts(sessionDir, map, onLine);
    expect(lines).toEqual(['{"a":1}']);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 8 });

    appendFileSync(path, '2}\n');
    tailSubagentTranscripts(sessionDir, map, onLine);
    tailSubagentTranscripts(sessionDir, map, onLine);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 16 });
  });

  it('stops on the byte budget per chunk and resumes without repeating a line', () => {
    const content = Array.from({ length: 12 }, (_, i) => `{"line":${String(i).padStart(2, '0')}}\n`).join('');
    transcript('agent-a.jsonl', content);
    const map = emptyMap();
    const { lines, onLine } = collector();
    const deps: SubagentTailDeps = { chunkBytes: 16 };

    let calls = 0;
    let exhausted = true;
    while (exhausted) {
      const result = tailSubagentTranscripts(sessionDir, map, onLine, { budget: { maxBytes: 32, deadlineMs: 1e9 }, deps });
      expect(result.bytesRead).toBeLessThanOrEqual(48);
      if (calls === 0) expect(result.budgetExhausted).toBe(true);
      exhausted = result.budgetExhausted;
      if (++calls > 100) throw new Error('did not converge');
    }

    expect(lines).toEqual(content.trimEnd().split('\n'));
  });

  it('stops when the injected clock passes the deadline and resumes next call', () => {
    transcript('agent-a.jsonl', '{"a":1}\n{"b":2}\n{"c":3}\n');
    const map = emptyMap();
    const { lines, onLine } = collector();
    let clock = 0;
    const deps: SubagentTailDeps = {
      chunkBytes: 8,
      now: () => clock,
    };
    const onLineAdvancing = (line: string): boolean => {
      clock += 100;
      return onLine(line);
    };

    const first = tailSubagentTranscripts(sessionDir, map, onLineAdvancing, { budget: { maxBytes: 1e9, deadlineMs: 100 }, deps });
    expect(first.budgetExhausted).toBe(true);
    expect(lines).toEqual(['{"a":1}']);

    for (let i = 0; i < 5; i++) {
      tailSubagentTranscripts(sessionDir, map, onLineAdvancing, { budget: { maxBytes: 1e9, deadlineMs: 100 }, deps });
    }
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('skips an oversized line resumably and never passes its bytes to the handler', () => {
    const path = transcript('agent-a.jsonl', `{"a":1}\n${'x'.repeat(40)}`);
    const map = emptyMap();
    const { lines, onLine } = collector();
    const deps: SubagentTailDeps = { chunkBytes: 8, lineMaxBytes: 16 };

    tailSubagentTranscripts(sessionDir, map, onLine, { deps });
    const entry = map.files['subagents/agent-a.jsonl']!;
    expect(entry.skipping).toBe(true);
    expect(entry.offset).toBe(48);
    expect(lines).toEqual(['{"a":1}']);

    appendFileSync(path, `${'y'.repeat(20)}\n{"b":2}\n`);
    tailSubagentTranscripts(sessionDir, map, onLine, { deps });

    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(lines.some((line) => line.includes('x') || line.includes('y'))).toBe(false);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 77 });
  });

  it('skips an over-limit line that ends in the chunk where it crosses the limit', () => {
    // 12 bytes carried after the first chunk, then 9 more and a newline: 21 > 16.
    transcript('agent-a.jsonl', `${'x'.repeat(12)}${'x'.repeat(9)}\n{"b":2}\n`);
    const map = emptyMap();
    const { lines, onLine } = collector();

    tailSubagentTranscripts(sessionDir, map, onLine, { deps: { chunkBytes: 12, lineMaxBytes: 16 } });

    expect(lines).toEqual(['{"b":2}']);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 30 });
  });

  it('keeps the offset before a failed line and delivers it again on the next call', () => {
    transcript('agent-a.jsonl', '{"a":1}\n{"b":2}\n');
    const map = emptyMap();
    const seen: string[] = [];
    let fail = true;
    const onLine = (line: string): boolean => {
      seen.push(line);
      return !(line === '{"b":2}' && fail);
    };

    const first = tailSubagentTranscripts(sessionDir, map, onLine);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 8 });
    expect(first.errors).toHaveLength(1);

    fail = false;
    tailSubagentTranscripts(sessionDir, map, onLine);
    expect(seen).toEqual(['{"a":1}', '{"b":2}', '{"b":2}']);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 16 });
  });

  it('leaves the entry unchanged and records one error when open throws', () => {
    transcript('agent-a.jsonl', '{"a":1}\n');
    const map: SubagentOffsetMap = { version: 1, files: { 'subagents/agent-a.jsonl': { offset: 2 } } };
    const deps: SubagentTailDeps = {
      openRead: () => {
        throw new Error('EMFILE');
      },
    };

    const result = tailSubagentTranscripts(sessionDir, map, () => true, { deps });

    expect(result.errors).toHaveLength(1);
    expect(result.changed).toBe(false);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 2 });
  });

  it('drains one transcript in one call where the normal budget would not', () => {
    const content = Array.from({ length: 20 }, (_, i) => `{"i":${i}}\n`).join('');
    const path = transcript('agent-a.jsonl', content);
    transcript('agent-0-other.jsonl', '{"other":1}\n');
    const deps: SubagentTailDeps = { chunkBytes: 16 };

    const tailed = collector();
    const tailResult = tailSubagentTranscripts(sessionDir, emptyMap(), tailed.onLine, {
      skipTranscripts: [],
      budget: { maxBytes: 32, deadlineMs: 1e9 },
      deps,
    });
    expect(tailResult.budgetExhausted).toBe(true);

    const drained = collector();
    const map = emptyMap();
    const result = drainSubagentTranscript(sessionDir, path, map, drained.onLine, { maxBytes: 1e6, deadlineMs: 1e9 }, deps);

    expect(result.budgetExhausted).toBe(false);
    expect(drained.lines).toEqual(content.trimEnd().split('\n'));
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: Buffer.byteLength(content) });
    expect(map.files['subagents/agent-0-other.jsonl']).toBeUndefined();
  });

  it('keys a transcript outside the session dir by its absolute path', () => {
    const outside = join(root, 'agent-outside.jsonl');
    writeFileSync(outside, '{"o":1}\n');
    const map = emptyMap();

    drainSubagentTranscript(sessionDir, outside, map, () => true);

    expect(map.files[outside]).toEqual({ offset: 8 });
  });

  it('skips transcripts named in skipTranscripts', () => {
    const skipped = transcript('agent-a.jsonl', '{"a":1}\n');
    transcript('agent-b.jsonl', '{"b":1}\n');
    const { lines, onLine } = collector();

    tailSubagentTranscripts(sessionDir, emptyMap(), onLine, { skipTranscripts: [skipped] });

    expect(lines).toEqual(['{"b":1}']);
  });

  it('returns a listing error', () => {
    const deps: SubagentTailDeps = {
      listTranscripts: () => ({ transcripts: [], errors: [{ path: subagentsDir, error: 'EACCES: permission denied' }] }),
    };

    const result = tailSubagentTranscripts(sessionDir, emptyMap(), () => true, { deps });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.path).toBe(subagentsDir);
    expect(result.errors[0]!.error).toContain('EACCES');
  });

  it('restarts at 0 when the saved offset is past the end of the file', () => {
    transcript('agent-a.jsonl', '{"a":1}\n');
    const map: SubagentOffsetMap = { version: 1, files: { 'subagents/agent-a.jsonl': { offset: 500 } } };
    const { lines, onLine } = collector();

    tailSubagentTranscripts(sessionDir, map, onLine);

    expect(lines).toEqual(['{"a":1}']);
    expect(map.files['subagents/agent-a.jsonl']).toEqual({ offset: 8 });
  });

  it('reads a corrupt map as empty and round-trips a written map', () => {
    const mapPath = subagentOffsetMapPath(root, SESSION);
    expect(mapPath).toBe(join(root, `${SESSION}.subagents.json`));
    expect(readSubagentOffsetMap(mapPath)).toEqual({ version: 1, files: {} });

    writeFileSync(mapPath, '{not json');
    expect(readSubagentOffsetMap(mapPath)).toEqual({ version: 1, files: {} });

    const map: SubagentOffsetMap = {
      version: 1,
      files: { 'subagents/agent-a.jsonl': { offset: 10 }, 'subagents/agent-b.jsonl': { offset: 4, skipping: true } },
    };
    writeSubagentOffsetMap(mapPath, map);
    expect(readSubagentOffsetMap(mapPath)).toEqual(map);
  });
});

describe('isRequestRecorded (PAN-6221 WI-2)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-subagent-tail-db-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is true only for a stored request id and false for a null db', () => {
    const db = openDatabase(join(root, 'overdeck.db'));
    try {
      const migration = readFileSync(join(packageRoot, 'drizzle', 'overdeck', '0000_overdeck_init.sql'), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        const trimmed = statement.trim();
        if (trimmed) db.exec(trimmed);
      }
      db.prepare('INSERT INTO cost_events (ts, request_id) VALUES (?, ?)').run(Date.now(), 'req_stored');

      expect(isRequestRecorded(db, 'req_stored')).toBe(true);
      expect(isRequestRecorded(db, 'req_other')).toBe(false);
      expect(isRequestRecorded(null, 'req_stored')).toBe(false);
    } finally {
      db.close();
    }
  });
});
