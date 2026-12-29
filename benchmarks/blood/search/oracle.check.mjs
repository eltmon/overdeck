import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { readCompleteJsonlLines } from '../../../src/lib/conversation-search/chunker.ts';
import { indexConversationFile } from '../../../src/lib/conversation-search/indexer.ts';
import { buildTranscript, createScratch, HELD_OUT_SEED, KIB, PRIMARY_SEED, sentinelFor, sha256 } from './corpus.mjs';
import { FULL_PLAN } from './harness.mjs';
import { decodeRows } from './metrics.mjs';
import {
  createOracleArm, decideCeiling, extractWithOracle, firstDifference, indexWithSource, measureCeiling, productSource, serializeChunk, summarizeCeiling,
} from './oracle.mjs';
import { createProvider, FIXED_NOW, openDb, readDatabase } from './worker.mjs';

const root = mkdtempSync(join(tmpdir(), 'blood-oracle-check-'));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, 'projects/synthetic'), { recursive: true });

let fileNumber = 0;
function fixture(content) {
  fileNumber += 1;
  const filePath = join(root, 'projects/synthetic', `case-${fileNumber}.jsonl`);
  writeFileSync(filePath, content);
  return filePath;
}

const line = (entry) => `${JSON.stringify(entry)}\n`;
const message = (role, content, extra = {}) => ({ type: role, timestamp: '2026-01-01T00:00:00.000Z', ...extra, message: { role, content } });
const text = (value) => [{ type: 'text', text: value }];

/** The stored range must hold exactly the JSON encoding of the chunk text. */
function assertSourceBytes(filePath, chunks) {
  const bytes = readFileSync(filePath);
  for (const chunk of chunks) {
    const raw = bytes.subarray(chunk.byteOffset, chunk.byteOffset + chunk.charLength).toString('utf8');
    assert.equal(JSON.parse(`"${raw}"`), chunk.text);
  }
}

describe('frozen extraction semantics', () => {
  const cases = {
    'escaped JSON': { content: line(message('assistant', text('a "quoted" \\ back\\slash\n\ttab \u0001'))), texts: ['a "quoted" \\ back\\slash\n\ttab \u0001'] },
    'raw and escaped surrogate pairs': {
      content: `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"raw 🚀 escaped \\ud83d\\ude80 lone \\ud83d end"}]}}\n`,
      texts: ['raw 🚀 escaped 🚀 lone \ud83d end'],
    },
    'combining marks stay decomposed': { content: line(message('assistant', text('e\u0301tude \u00e9tude'))), texts: ['e\u0301tude \u00e9tude'] },
    'CRLF line ends': { content: line(message('user', 'first')).replace('\n', '\r\n') + line(message('assistant', text('second'))), texts: ['first', 'second'] },
    'queued prompt after an attachment reference': {
      content: line({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: '@/synthetic/a.png\nqueued words' } }),
      texts: ['queued words'], origins: ['prompt'],
    },
    'injected, meta and typed user text': {
      content: line(message('user', '<system-reminder>note</system-reminder>')) + line(message('user', 'meta', { isMeta: true })) + line(message('user', 'typed')),
      texts: ['<system-reminder>note</system-reminder>', 'meta', 'typed'], origins: ['injected', 'injected', 'prompt'],
    },
    'tool-only blocks and request blobs': {
      content: line(message('user', [{ type: 'tool_result', content: 'output' }])) + line({ type: 'api-request-blob', message: { role: 'user', content: 'copy' } }) + line(message('assistant', [{ type: 'tool_use', name: 'x' }])),
      texts: [],
    },
    'malformed, blank and unknown lines': { content: `{"type":"user"\n\n   \nnull\n${line(message('user', 'after'))}`, texts: ['after'] },
    'repeated text in one message': { content: line({ ...message('assistant', [...text('same'), ...text('same')]), summary: 'same' }), texts: ['same', 'same'] },
  };

  for (const [name, { content, texts, origins }] of Object.entries(cases)) {
    it(name, async () => {
      const filePath = fixture(content);
      const { chunks, endOffset } = await extractWithOracle({ filePath });
      assert.deepEqual(chunks.map((chunk) => chunk.text), texts);
      if (origins) assert.deepEqual(chunks.map((chunk) => chunk.origin), origins);
      assert.equal(endOffset, Buffer.byteLength(content));
      if (name !== 'raw and escaped surrogate pairs') assertSourceBytes(filePath, chunks);
      for (const chunk of chunks) serializeChunk(chunk);
    });
  }

  it('joins a character split across two read buffers', async () => {
    // createReadStream reads 64 KiB at a time; shift the emoji over that edge one byte at a time.
    for (let shift = 0; shift < 4; shift += 1) {
      const prefix = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"';
      const filler = 'x'.repeat(64 * KIB - prefix.length - 3 + shift);
      const filePath = fixture(`${prefix}${filler}🚀 done"}]}}\n`);
      const { chunks } = await extractWithOracle({ filePath });
      assert.deepEqual(chunks.map((chunk) => chunk.text), [`${filler}🚀 done`]);
      assertSourceBytes(filePath, chunks);
    }
  });

  it('stops before a partial last line and resumes there after an append', async () => {
    const complete = line(message('user', 'complete'));
    const rest = line(message('assistant', text('später 🚀')));
    const filePath = fixture(complete + rest.slice(0, 40));
    const first = await extractWithOracle({ filePath });
    assert.deepEqual(first.chunks.map((chunk) => chunk.text), ['complete']);
    assert.equal(first.endOffset, Buffer.byteLength(complete));
    appendFileSync(filePath, rest.slice(40));
    const second = await extractWithOracle({ filePath, fromOffset: first.endOffset });
    assert.deepEqual(second.chunks.map((chunk) => chunk.text), ['später 🚀']);
    const whole = await extractWithOracle({ filePath });
    assert.equal(firstDifference(whole, { chunks: [...first.chunks, ...second.chunks], endOffset: second.endOffset }), null);
  });

  it('gives the same chunks when a run restarts at any line boundary, on both seeds', async () => {
    for (const seed of [PRIMARY_SEED, HELD_OUT_SEED]) {
      const { buffer } = buildTranscript({ seed, bytes: 48 * KIB, sentinel: sentinelFor(seed, 'restart') });
      const filePath = fixture(buffer);
      const whole = await extractWithOracle({ filePath });
      assertSourceBytes(filePath, whole.chunks);
      const boundaries = [];
      for await (const { lineEndOffset } of readCompleteJsonlLines(filePath, 0)) boundaries.push(lineEndOffset);
      for (const boundary of boundaries.filter((_, index) => index % 5 === 0)) {
        const head = await extractWithOracle({ filePath, toOffset: boundary });
        const tail = await extractWithOracle({ filePath, fromOffset: boundary });
        assert.equal(firstDifference(whole, { chunks: [...head.chunks, ...tail.chunks], endOffset: tail.endOffset }), null);
      }
    }
  });
});

describe('oracle comparison', () => {
  const setup = async () => {
    const filePath = fixture(line(message('user', 'typed')) + line(message('assistant', [...text('same'), ...text('same')])) + '{"type":"user"');
    return extractWithOracle({ filePath });
  };
  const change = (extraction, index, fields) => ({ ...extraction, chunks: extraction.chunks.map((chunk, at) => (at === index ? { ...chunk, ...fields } : chunk)) });

  it('accepts an equal extraction', async () => {
    const expected = await setup();
    assert.equal(firstDifference(expected, structuredClone(expected)), null);
  });

  it('rejects a one-byte error, a wrong origin and an omitted duplicate', async () => {
    const expected = await setup();
    assert.equal(firstDifference(expected, change(expected, 1, { byteOffset: expected.chunks[1].byteOffset + 1 })).field, 'byteOffset');
    assert.equal(firstDifference(expected, change(expected, 1, { charLength: expected.chunks[1].charLength - 1 })).field, 'charLength');
    assert.equal(firstDifference(expected, change(expected, 0, { origin: 'injected' })).field, 'origin');
    assert.deepEqual(firstDifference(expected, { ...expected, chunks: expected.chunks.slice(0, 2) }), { index: 2, field: 'chunk', expected: 'same', actual: null });
  });

  it('rejects an end offset past an incomplete record', async () => {
    const expected = await setup();
    const past = { ...expected, endOffset: expected.endOffset + Buffer.byteLength('{"type":"user"') };
    assert.equal(firstDifference(expected, past).field, 'endOffset');
  });

  it('rejects a missing or unknown field', async () => {
    const [chunk] = (await setup()).chunks;
    const { origin: _origin, ...missing } = chunk;
    assert.throws(() => serializeChunk(missing), /frozen set/);
    assert.throws(() => serializeChunk({ ...chunk, extra: 1 }), /frozen set/);
  });
});

describe('copied indexer loop', () => {
  let databaseNumber = 0;
  /** Run `index` on a new database and return everything it stored. */
  async function store(index, filePath, { signal, before, wrap = (db) => db } = {}) {
    databaseNumber += 1;
    const dbPath = join(root, `db-${databaseNumber}.db`);
    const db = openDb(dbPath, 2);
    try {
      before?.(db);
      let error;
      const provider = createProvider(2);
      const result = await index({
        filePath, db: wrap(db), provider, signal, now: () => FIXED_NOW,
        config: { enabled: true, provider: 'openai', model: provider.model, dbPath },
      }).catch((caught) => { error = caught.name; });
      return { result, error, batches: provider.batches, stored: readDatabase(dbPath) };
    } finally {
      db.close();
    }
  }
  const replay = async (options) => {
    const arm = createOracleArm('replay');
    await arm.load({ file: options.filePath, fromOffset: options.db.getCursor(options.filePath) });
    return arm.index(options);
  };
  const loops = { driver: (options) => indexWithSource(options, productSource), replay };
  const transcript = (seed, bytes) => fixture(buildTranscript({ seed, bytes, sentinel: sentinelFor(seed, 'loop') }).buffer);

  for (const [name, loop] of Object.entries(loops)) {
    it(`${name} stores the same rows, result and cursor as indexConversationFile`, async () => {
      for (const seed of [PRIMARY_SEED, HELD_OUT_SEED]) {
        const filePath = transcript(seed, 256 * KIB);
        const expected = await store(indexConversationFile, filePath);
        assert.ok(expected.batches > 1);
        assert.deepEqual(await store(loop, filePath), expected);
        // Restart from a cursor in the middle of the file.
        const middle = expected.stored.chunks[Math.floor(expected.stored.chunks.length / 2)];
        const bytes = readFileSync(filePath);
        const before = (db) => db.setCursor(filePath, bytes.indexOf(0x0a, middle.byte_offset) + 1);
        assert.deepEqual(await store(loop, filePath, { before }), await store(indexConversationFile, filePath, { before }));
      }
    });

    it(`${name} matches on a partial tail, a finished file and a missing file`, async () => {
      const partial = fixture(`${line(message('user', 'whole'))}{"type":"user"`);
      assert.deepEqual(await store(loop, partial), await store(indexConversationFile, partial));
      const before = (db) => db.setCursor(partial, 1e6);
      assert.deepEqual(await store(loop, partial, { before }), await store(indexConversationFile, partial, { before }));
      const missing = join(root, 'projects/synthetic/none.jsonl');
      assert.deepEqual(await store(loops.driver, missing), await store(indexConversationFile, missing));
    });

    it(`${name} keeps the last committed batch when cancelled during a batch`, async () => {
      const filePath = transcript(PRIMARY_SEED, 256 * KIB);
      const cancelled = (index) => {
        const controller = new AbortController();
        let transactions = 0;
        const wrap = (db) => ({ ...db, runInTransaction: (fn) => {
          transactions += 1;
          const value = db.runInTransaction(fn);
          if (transactions === 1) controller.abort();
          return value;
        } });
        return store(index, filePath, { signal: controller.signal, wrap });
      };
      const expected = await cancelled(indexConversationFile);
      assert.equal(expected.error, 'AbortError');
      assert.equal(expected.stored.chunks.length, 64);
      assert.deepEqual(await cancelled(loop), expected);
    });

    it(`${name} rolls back a batch when a write fails`, async () => {
      const filePath = transcript(PRIMARY_SEED, 256 * KIB);
      const failing = (index) => {
        let writes = 0;
        return store(index, filePath, { wrap: (db) => ({ ...db, upsertEmbedding: (...args) => {
          writes += 1;
          if (writes === 70) throw new Error('embedding write failed');
          db.upsertEmbedding(...args);
        } }) });
      };
      const expected = await failing(indexConversationFile);
      assert.equal(expected.result.errors[0].message, 'embedding write failed');
      assert.equal(expected.stored.chunks.length, 64);
      assert.deepEqual(await failing(loop), expected);
    });
  }
});

describe('ceiling decision', () => {
  const saving = (low, point, high) => ({ p95: { relative: point, relativeCi: [low, high] } });

  it('stops only when the upper bound is below 30%', () => {
    assert.equal(decideCeiling(saving(0.2, 0.25, 0.299)).proceed, false);
    assert.equal(decideCeiling(saving(0.2, 0.25, 0.30)).proceed, true);
    assert.equal(decideCeiling(saving(0.4, 0.5, 0.6)).proceed, true);
    assert.match(decideCeiling(saving(0.2, 0.25, 0.299)).reason, /25\.0%.*20\.0% to 29\.9%/);
  });
});

describe('ceiling measurement', () => {
  it('pairs replay with the product on small fixtures and keeps cursors and hits equal', async () => {
    const plan = {
      ...FULL_PLAN, mixedBytes: 32 * KIB, primaryBytes: 96 * KIB, appendBytes: 16 * KIB,
      warmups: 0, warmPairs: 2, coldPairs: 0, liveSessions: 1, missingSessions: 1, movedSessions: 1,
    };
    const { rows } = await measureCeiling({ scratch: createScratch(root, root), plan, sensitivityPlan: { warmups: 0, warmPairs: 1, coldPairs: 0 } });
    assert.deepEqual(rows.filter((row) => !row.ok), []);
    const summary = summarizeCeiling(rows);
    assert.equal(summary.savings['burst-4x8m'].pairs, 2);
    assert.equal(rows.find((row) => row.workload === 'burst-4x8m').jobs.length, 4);
    assert.equal(typeof summary.decision.proceed, 'boolean');
  });

  it('matches its raw rows and the baseline digests when published', () => {
    const file = (name) => join(import.meta.dirname, name);
    assert.ok(existsSync(file('ceiling.json')), 'ceiling.json is missing');
    const { manifest, rowsFile, schema: _schema, fixtures: _fixtures, ...stored } = JSON.parse(readFileSync(file('ceiling.json'), 'utf8'));
    const packed = readFileSync(file('ceiling.jsonl.gz'));
    assert.equal(sha256(packed), rowsFile.sha256);
    const rows = decodeRows(packed);
    assert.equal(rows.length, rowsFile.rows);
    assert.deepEqual(JSON.parse(JSON.stringify(summarizeCeiling(rows))), stored);
    const baseline = JSON.parse(readFileSync(file('baseline.json'), 'utf8'));
    assert.deepEqual(manifest.sourceSha256, baseline.manifest.sourceSha256);
    for (const name of Object.keys(baseline.digests).filter((workload) => workload in stored.digests)) {
      assert.equal(stored.digests[name], baseline.digests[name], name);
    }
    const [low, high] = stored.savings[stored.decision.workload].p95.relativeCi;
    assert.ok(low <= high);
    assert.equal(stored.decision.proceed, high >= 0.3);
  });
});
