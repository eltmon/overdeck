/**
 * Frozen search semantics and the free-extraction ceiling (PAN-7964 WI-2).
 *
 * The oracle is the unmodified product chunker. The ceiling replays its chunks
 * from memory into a copy of the indexer's batch loop, so it shows the most any
 * faster extractor could save: no read, no parse and no transfer.
 */
import { promises as fs } from 'node:fs';

import { chunkConversationJsonl, getLastCompleteJsonlOffset } from '../../../src/lib/conversation-search/chunker.ts';
import { parentSessionIdFromPath, projectIdFromPath, sessionIdFromPath } from '../../../src/lib/conversation-search/transcript-paths.ts';
import { MIX, PRIMARY_SEED } from './corpus.mjs';
import { buildFixtures, prepareScratch, runCell, writeTranscript } from './harness.mjs';
import { assertParity, HELD_OUT_WORKLOADS, pairedSavings, pairRows, summarizeCells } from './metrics.mjs';

/** Every field of ConversationChunkRecord. A field added to the product type must be added here. */
export const CHUNK_FIELDS = Object.freeze([
  'sessionId', 'projectId', 'parentSessionId', 'role', 'ts', 'origin',
  'byteOffset', 'charLength', 'text', 'tokenCount', 'sourceLineEndOffset',
]);

/** Adoption threshold of the measurement protocol, and the stop rule for the ceiling. */
export const REQUIRED_SAVING = 0.30;
const BATCH_SIZE = 64;

/** One canonical line per chunk. An unknown or missing field is an error, not a silent omission. */
export function serializeChunk(chunk) {
  const keys = Object.keys(chunk);
  if (keys.length !== CHUNK_FIELDS.length || CHUNK_FIELDS.some((field) => !(field in chunk))) {
    throw new Error(`chunk fields differ from the frozen set: ${keys.join(', ')}`);
  }
  return JSON.stringify(CHUNK_FIELDS.map((field) => chunk[field]));
}

const identityOf = (filePath) => ({
  sessionId: sessionIdFromPath(filePath),
  projectId: projectIdFromPath(filePath),
  parentSessionId: parentSessionIdFromPath(filePath),
});

/** Chunks and the end offset the product would store for one byte range. */
export async function extractWithOracle({ filePath, fromOffset = 0, toOffset, signal, ...windows }) {
  const chunks = [];
  for await (const chunk of chunkConversationJsonl({ filePath, ...identityOf(filePath), fromOffset, toOffset, signal, ...windows })) chunks.push(chunk);
  return { chunks, endOffset: await getLastCompleteJsonlOffset(filePath, fromOffset, toOffset, signal) };
}

/** The first difference between two extractions, or null when they agree on every field and the cursor. */
export function firstDifference(expected, actual) {
  const count = Math.max(expected.chunks.length, actual.chunks.length);
  for (let index = 0; index < count; index += 1) {
    const [left, right] = [expected.chunks[index], actual.chunks[index]];
    if (!left || !right) return { index, field: 'chunk', expected: left?.text ?? null, actual: right?.text ?? null };
    if (serializeChunk(left) === serializeChunk(right)) continue;
    const field = CHUNK_FIELDS.find((name) => JSON.stringify(left[name]) !== JSON.stringify(right[name]));
    return { index, field, expected: left[field], actual: right[field] };
  }
  if (expected.endOffset !== actual.endOffset) return { index: null, field: 'endOffset', expected: expected.endOffset, actual: actual.endOffset };
  return null;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException('Conversation search indexing aborted', 'AbortError');
}

/**
 * indexConversationFile's batch loop with the extraction step replaced.
 * `source` gives the end offset and an iterable of chunks; everything else, from
 * the stat to the final cursor, follows src/lib/conversation-search/indexer.ts.
 */
export async function indexWithSource({ filePath, db, provider, now, signal, batchSize = BATCH_SIZE }, source) {
  const result = { filesScanned: 1, filesIndexed: 0, chunksIndexed: 0, chunksSkipped: 0, sessionsPruned: 0, errors: [], disabled: false };
  const skipped = () => {
    result.chunksSkipped += 1;
    return result;
  };
  const writeBatch = async (batch) => {
    throwIfAborted(signal);
    const texts = batch.map((chunk) => chunk.text);
    const embedded = signal ? await provider.embed(texts, { signal }) : await provider.embed(texts);
    const indexedAt = now?.() ?? new Date().toISOString();
    db.runInTransaction(() => {
      batch.forEach((chunk, index) => {
        const { sourceLineEndOffset: _sourceLineEndOffset, ...insert } = chunk;
        const rowid = db.upsertChunk({ ...insert, origin: chunk.origin, indexedAt });
        const embedding = embedded.embeddings[index];
        if (embedding) db.upsertEmbedding(rowid, embedding, chunk.origin);
      });
      db.setCursor(filePath, Math.max(...batch.map((chunk) => chunk.sourceLineEndOffset)));
    });
    result.chunksIndexed += batch.length;
  };
  try {
    throwIfAborted(signal);
    const stat = await fs.stat(filePath);
    const fromOffset = db.getCursor(filePath);
    if (fromOffset >= stat.size) return skipped();
    const range = { filePath, fromOffset, toOffset: stat.size, signal };
    const endOffset = await source.endOffset(range);
    if (endOffset <= fromOffset) return skipped();

    let batch = [];
    const add = async (chunk) => {
      batch.push(chunk);
      if (batch.length < batchSize) return;
      const full = batch;
      batch = [];
      await writeBatch(full);
    };
    const chunks = source.chunks(range);
    // A plain array is walked without awaiting each item, so replay stays optimistic.
    if (Array.isArray(chunks)) {
      for (let start = 0; start < chunks.length; start += batchSize) await writeBatch(chunks.slice(start, start + batchSize));
    } else {
      for await (const chunk of chunks) await add(chunk);
      if (batch.length > 0) await writeBatch(batch);
    }
    if (result.chunksIndexed === 0) result.chunksSkipped += 1;
    db.setCursor(filePath, endOffset);
    result.filesIndexed = result.chunksIndexed > 0 ? 1 : 0;
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    if (error.code === 'ENOENT') return skipped();
    result.errors.push({ filePath, message: error.message });
    return result;
  }
}

/** The product's own extraction. Used to prove the copied loop before it carries a replay. */
export const productSource = {
  endOffset: ({ filePath, fromOffset, toOffset, signal }) => getLastCompleteJsonlOffset(filePath, fromOffset, toOffset, signal),
  chunks: (range) => chunkConversationJsonl({ ...range, ...identityOf(range.filePath) }),
};

/** Arms for worker.mjs. `load` runs before the clock and is free by design. */
export function createOracleArm(name) {
  if (name === 'driver') return { index: (options) => indexWithSource(options, productSource) };
  if (name !== 'replay') throw new Error(`unknown oracle arm: ${name}`);
  const loaded = new Map();
  return {
    async load(job) {
      if (!loaded.has(job.file)) loaded.set(job.file, await extractWithOracle({ filePath: job.file, fromOffset: job.fromOffset }));
    },
    index: (options) => {
      const extraction = loaded.get(options.filePath);
      if (!extraction) throw new Error('replay was not loaded');
      return indexWithSource(options, { endOffset: () => extraction.endOffset, chunks: () => extraction.chunks });
    },
  };
}

/** Savings of `challenger` over `control` at p50 and p95 for one workload and phase. */
export function savingsFor(rows, workload, control, challenger, phase = 'warm') {
  const pairs = pairRows(rows.filter((row) => row.workload === workload && row.phase === phase), control, challenger);
  return { pairs: pairs.length, p50: pairedSavings(pairs, 0.5), p95: pairedSavings(pairs, 0.95) };
}

/** Free extraction that cannot save 30% at p95 ends the native work. Anything else only allows the next test. */
export function decideCeiling(primary) {
  const [low, high] = primary.p95.relativeCi;
  const percent = (value) => `${(value * 100).toFixed(1)}%`;
  const evidence = `free extraction saves ${percent(primary.p95.relative)} of primary p95 (95% interval ${percent(low)} to ${percent(high)})`;
  if (high < REQUIRED_SAVING) {
    return { proceed: false, reason: `${evidence}; the upper bound is below the required ${percent(REQUIRED_SAVING)}` };
  }
  return { proceed: true, reason: `${evidence}; the upper bound does not rule out the required ${percent(REQUIRED_SAVING)}` };
}

/**
 * Side cases, fixed before the ceiling was measured. They show how far the
 * answer depends on assumptions of the corpus; they never change the decision.
 */
export const SENSITIVITY = Object.freeze({
  'text-light-8m': { mix: { longEscaped: 0.05, shortLines: 0.05, nonAscii: 0.03, toolRecords: 0.45, metadataBlobs: 0.40, repeatedFields: 0.02 }, dimensions: 2 },
  'text-heavy-8m': { mix: { longEscaped: 0.60, shortLines: 0.15, nonAscii: 0.15, toolRecords: 0.06, metadataBlobs: 0.02, repeatedFields: 0.02 }, dimensions: 2 },
  'vectors-1536-8m': { mix: MIX, dimensions: 1536 },
});
export const SENSITIVITY_PAIRS = Object.freeze({ warmups: 3, warmPairs: 20, coldPairs: 0 });

const DECISION_WORKLOAD = 'primary-8m';
/** The repeat has its own name, so its rows are never pooled with the first attempt. */
const REPEAT_WORKLOAD = 'primary-8m-repeat';
const straddles = ([low, high], threshold) => low < threshold && threshold <= high;

export async function measureCeiling({ scratch, plan, sensitivityPlan = SENSITIVITY_PAIRS, onRow }) {
  prepareScratch(scratch);
  const { manifest: fixtures, workloads } = await buildFixtures(scratch, plan);
  const rows = [];
  const cell = (workloadName, workload, cellPlan, arms, dimensions = 2) => runCell({
    arms, workloadName, workload, scratch, plan: cellPlan, dimensions,
    onRow: (row) => {
      rows.push({ kind: 'request', ...row });
      onRow?.(row);
    },
  });
  const all = ['baseline', 'driver', 'replay'];
  await cell(DECISION_WORKLOAD, workloads[DECISION_WORKLOAD], plan, all);
  if (straddles(savingsFor(rows, DECISION_WORKLOAD, 'baseline', 'replay').p95.relativeCi, REQUIRED_SAVING)) {
    await cell(REPEAT_WORKLOAD, workloads[DECISION_WORKLOAD], { ...plan, warmPairs: plan.warmPairs * 2, coldPairs: 0 }, all);
  }
  for (const name of ['mixed-256k', 'append-256k']) await cell(name, workloads[name], plan, all);
  await cell('burst-4x8m', workloads['burst-4x8m'], plan, ['baseline', 'replay']);
  for (const name of HELD_OUT_WORKLOADS) await cell(name, workloads[name], { warmups: 0, warmPairs: 1, coldPairs: 0 }, all);
  for (const [name, { mix, dimensions }] of Object.entries(SENSITIVITY)) {
    const { entry, job } = writeTranscript(scratch, { name, seed: PRIMARY_SEED, bytes: plan.primaryBytes, mix });
    fixtures.push(entry);
    await cell(name, { jobs: [job] }, sensitivityPlan, ['baseline', 'replay'], dimensions);
  }
  return { fixtures, rows };
}

/** Recomputed from raw rows, so a stored summary can be checked. */
export function summarizeCeiling(rows) {
  const names = [...new Set(rows.map((row) => row.workload))].filter((name) => !HELD_OUT_WORKLOADS.includes(name));
  const savings = Object.fromEntries(names.map((name) => [name, savingsFor(rows, name, 'baseline', 'replay')]));
  const decidedOn = savings[REPEAT_WORKLOAD] ? REPEAT_WORKLOAD : DECISION_WORKLOAD;
  return {
    digests: assertParity(rows),
    cells: summarizeCells(rows),
    savings,
    /** The copied loop with the product's own extraction, against the product. Near zero means the copy is fair. */
    copiedLoop: Object.fromEntries(names.filter((name) => rows.some((row) => row.workload === name && row.arm === 'driver'))
      .map((name) => [name, savingsFor(rows, name, 'baseline', 'driver')])),
    decision: { workload: decidedOn, repeated: decidedOn === REPEAT_WORKLOAD, ...decideCeiling(savings[decidedOn]) },
  };
}
