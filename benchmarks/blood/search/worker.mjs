/**
 * One isolated Node worker for one arm (PAN-7964). It reads JSON lines on stdin
 * and answers on stdout. The parent owns the clock for whole requests; marks made
 * here share its monotonic clock.
 */
import { copyFileSync, createReadStream, promises as fsPromises, rmSync } from 'node:fs';
import net from 'node:net';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

import { sha256 } from './corpus.mjs';
import { nowNs } from './metrics.mjs';
import {
  chunkConversationJsonl,
  chunkJsonlLine,
  getLastCompleteJsonlOffset,
  readCompleteJsonlLines,
} from '../../../src/lib/conversation-search/chunker.ts';
import { discoverConversationJsonlFiles, indexConversationFile, pruneStaleIndexedSessions } from '../../../src/lib/conversation-search/indexer.ts';
import { projectIdFromPath, sessionIdFromPath } from '../../../src/lib/conversation-search/transcript-paths.ts';
import { openEmbeddingsDb } from '../../../src/lib/overdeck/conversations-search.ts';

export const FIXED_NOW = '2026-01-01T00:00:00.000Z';
const MODEL = 'text-embedding-3-small';

/** Any network use inside a worker is counted and refused. */
let externalCalls = 0;
function refuseNetwork() {
  const refuse = () => {
    externalCalls += 1;
    throw new Error('network use is not allowed in the experiment');
  };
  globalThis.fetch = refuse;
  net.Socket.prototype.connect = refuse;
}

/** Deterministic in-process vectors derived from the text length. No model, key or network. */
export function createProvider(dimensions = 2) {
  const provider = {
    provider: 'openai',
    model: MODEL,
    enabled: true,
    batches: 0,
    texts: 0,
    estimateCost: () => ({ provider: 'openai', model: MODEL, tokenCount: 0, pricePerMillionTokens: 0, estimatedUsd: 0 }),
    embed: async (texts) => {
      provider.batches += 1;
      provider.texts += texts.length;
      const embeddings = texts.map((text) => {
        const vector = new Float32Array(dimensions).fill(0.1);
        vector[0] = (text.length % 97) / 97;
        return vector;
      });
      return { model: MODEL, embeddings };
    },
  };
  return provider;
}

const configFor = (dbPath) => ({ enabled: true, provider: 'openai', model: MODEL, apiKeyRef: undefined, dbPath });

export function openDb(path, dimensions) {
  const db = openEmbeddingsDb(path, dimensions);
  if (!db.available) throw new Error(`embeddings database unavailable: ${db.unavailableReason}`);
  return db;
}

/** Wrap a database and provider so each call adds its time to `stages`. */
export function instrument(db, provider) {
  const stages = {
    getCursorNs: 0, embedNs: 0, transactionNs: 0, transactions: 0,
    upsertChunkNs: 0, upsertEmbeddingNs: 0, cursorInTransactionNs: 0, cursorOutsideNs: 0,
    listCursorsNs: 0, deleteSessionNs: 0, deleteCursorNs: 0,
  };
  let inside = false;
  const timed = (name, call) => {
    const start = nowNs();
    try {
      return call();
    } finally {
      stages[name] += nowNs() - start;
    }
  };
  return {
    stages,
    db: {
      ...db,
      getCursor: (path) => timed('getCursorNs', () => db.getCursor(path)),
      upsertChunk: (chunk) => timed('upsertChunkNs', () => db.upsertChunk(chunk)),
      upsertEmbedding: (...args) => timed('upsertEmbeddingNs', () => db.upsertEmbedding(...args)),
      setCursor: (...args) => timed(inside ? 'cursorInTransactionNs' : 'cursorOutsideNs', () => db.setCursor(...args)),
      listFileCursors: () => timed('listCursorsNs', () => db.listFileCursors()),
      deleteSession: (id) => timed('deleteSessionNs', () => db.deleteSession(id)),
      deleteCursor: (path) => timed('deleteCursorNs', () => db.deleteCursor(path)),
      runInTransaction: (fn) => {
        stages.transactions += 1;
        inside = true;
        try {
          return timed('transactionNs', () => db.runInTransaction(fn));
        } finally {
          inside = false;
        }
      },
    },
    provider: {
      ...provider,
      embed: async (texts, options) => {
        const start = nowNs();
        try {
          return await provider.embed(texts, options);
        } finally {
          stages.embedNs += nowNs() - start;
        }
      },
    },
  };
}

/** Time the metadata checks pruneStaleIndexedSessions makes; it awaits them one at a time. */
async function withTimedStat(run) {
  const original = fsPromises.stat;
  let statNs = 0;
  let statCalls = 0;
  fsPromises.stat = async (...args) => {
    const start = nowNs();
    try {
      return await original.apply(fsPromises, args);
    } finally {
      statNs += nowNs() - start;
      statCalls += 1;
    }
  };
  try {
    const value = await run();
    return { value, statNs, statCalls };
  } finally {
    fsPromises.stat = original;
  }
}

/** Read every stored field in insertion order, so a digest covers text, origin, offsets and cursors. */
export function readDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      chunks: db.prepare(`SELECT rowid, session_id, project_id, parent_session_id, role, ts, origin, byte_offset, char_length, text, token_count, indexed_at
        FROM chunks ORDER BY rowid`).all(),
      cursors: db.prepare('SELECT file_path, byte_offset FROM file_cursors ORDER BY file_path').all()
        .map((row) => ({ file: basename(row.file_path), byteOffset: row.byte_offset })),
      vectors: db.prepare('SELECT count(*) AS count FROM chunks_vec_rowids').get().count,
    };
  } finally {
    db.close();
  }
}

/** Index one file and search until the last record's sentinel is returned. */
async function indexAndSearch({ index, db, provider, job }) {
  const indexStart = nowNs();
  const result = await index({ filePath: job.file, db, provider, config: configFor('unused'), now: () => FIXED_NOW });
  const searchStart = nowNs();
  const hits = db.searchBm25(job.sentinel, 5);
  const searchEnd = nowNs();
  if (result.disabled || result.errors.length > 0) throw new Error(`indexing failed: ${result.unavailableReason ?? result.errors[0].message}`);
  if (hits.length !== 1 || !hits[0].text.includes(job.sentinel)) throw new Error(`sentinel ${job.sentinel} returned ${hits.length} hits`);
  return {
    chunks: result.chunksIndexed,
    hits: hits.map(({ rowid, sessionId, byteOffset, score }) => ({ rowid, sessionId, byteOffset, score })),
    indexNs: searchStart - indexStart,
    searchNs: searchEnd - searchStart,
  };
}

/** Arms that live in later experiment files load on first use, so the baseline needs none of them. */
async function loadArm(name) {
  if (name === 'baseline' || name === 'instrumented') return { index: indexConversationFile };
  if (name === 'driver' || name === 'replay') return (await import('./oracle.mjs')).createOracleArm(name);
  throw new Error(`unknown arm: ${name}`);
}

let arm;
let armName;
let state;

const operations = {
  async open({ dbPath, template, dimensions }) {
    if (template) copyFileSync(template, dbPath);
    state = { dbPath, db: openDb(dbPath, dimensions), provider: createProvider(dimensions), hits: [] };
    return {};
  },
  /** Preparation an arm gets for free. The parent never counts it. */
  async load({ job }) {
    await arm.load?.(job);
    return {};
  },
  async index({ job }) {
    const probe = armName === 'instrumented' ? instrument(state.db, state.provider) : undefined;
    const outcome = await indexAndSearch({ index: arm.index, db: probe?.db ?? state.db, provider: probe?.provider ?? state.provider, job });
    state.hits.push(...outcome.hits);
    return { ...outcome, stages: probe?.stages };
  },
  /** Stale-session cleanup, never mixed with an extraction measurement. */
  async cleanup({ roots }) {
    const discoverStart = nowNs();
    const files = await discoverConversationJsonlFiles(roots);
    const discoverNs = nowNs() - discoverStart;
    const pruneStart = nowNs();
    if (armName !== 'instrumented') {
      const pruned = await pruneStaleIndexedSessions(state.db, files);
      return { chunks: 0, files: files.length, pruned, discoverNs, pruneNs: nowNs() - pruneStart };
    }
    const probe = instrument(state.db, state.provider);
    const timed = await withTimedStat(() => pruneStaleIndexedSessions(probe.db, files));
    return {
      chunks: 0, files: files.length, pruned: timed.value, discoverNs, pruneNs: nowNs() - pruneStart,
      stages: { ...probe.stages, statNs: timed.statNs, statCalls: timed.statCalls },
    };
  },
  /** Setup only: store four small chunks and a cursor for each cleanup session. */
  async seedSessions({ sessions }) {
    const { db } = state;
    db.runInTransaction(() => {
      for (const { sessionId, cursorPath } of sessions) {
        for (let part = 0; part < 4; part += 1) {
          const text = `${sessionId} part ${part} of a synthetic session`;
          const rowid = db.upsertChunk({ sessionId, projectId: 'old-project', role: 'user', origin: 'prompt', byteOffset: part * 100, charLength: text.length, text, tokenCount: 8, indexedAt: FIXED_NOW });
          db.upsertEmbedding(rowid, new Float32Array(db.dimensions).fill(0.5), 'prompt');
        }
        db.setCursor(cursorPath, 1);
      }
    });
    return {};
  },
  /** Setup only: close the database and leave it on disk as a template. */
  async keep() {
    state.db.close();
    state = undefined;
    return {};
  },
  /** Close the database and report what it holds. Always outside the timed path. */
  async close() {
    const { db, dbPath, hits, provider } = state;
    const stored = readDatabase(dbPath);
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
    state = undefined;
    const sessions = [...new Set(stored.chunks.map((row) => row.session_id))];
    return {
      digest: sha256(JSON.stringify({ ...stored, hits })),
      chunkRows: stored.chunks.length,
      sessions: sessions.length,
      movedSessions: sessions.filter((id) => id.startsWith('moved-')).length,
      cursors: stored.cursors,
      vectors: stored.vectors,
      providerBatches: provider.batches,
      externalCalls,
    };
  },
  /** Standalone passes over one byte range. Each stage runs alone, so none contains another by accident. */
  async stages({ job, repeats }) {
    const context = { sessionId: sessionIdFromPath(job.file), projectId: projectIdFromPath(job.file), parentSessionId: null };
    const lines = [];
    for await (const line of readCompleteJsonlLines(job.file, job.fromOffset)) lines.push(line);
    const passes = {
      rawReadNs: async () => { for await (const _ of createReadStream(job.file, { start: job.fromOffset })); },
      lineSplitNs: async () => { for await (const _ of readCompleteJsonlLines(job.file, job.fromOffset)); },
      lastOffsetScanNs: () => getLastCompleteJsonlOffset(job.file, job.fromOffset),
      chunkCpuNs: async () => { for (const line of lines) chunkJsonlLine(line, { ...context, maxTokens: 512, overlapTokens: 64 }); },
      chunkStreamNs: async () => { for await (const _ of chunkConversationJsonl({ filePath: job.file, ...context, fromOffset: job.fromOffset })); },
    };
    const samples = [];
    for (let repeat = -5; repeat < repeats; repeat += 1) {
      const sample = {};
      for (const [name, pass] of Object.entries(passes)) {
        const start = nowNs();
        await pass();
        sample[name] = nowNs() - start;
      }
      if (repeat >= 0) samples.push(sample);
    }
    return { samples };
  },
};

async function main() {
  armName = process.argv[2];
  arm = await loadArm(armName);
  refuseNetwork();
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    const receivedNs = nowNs();
    const { id, op, ...input } = JSON.parse(line);
    const cpu = process.cpuUsage();
    let reply;
    try {
      reply = { value: await operations[op](input) };
    } catch (error) {
      reply = { error: error instanceof Error ? error.message : String(error) };
    }
    const finishedNs = nowNs();
    const total = process.cpuUsage();
    const body = JSON.stringify(reply);
    const marks = { receivedNs, finishedNs, serializeNs: nowNs() - finishedNs, cpuUserUs: total.user - cpu.user, cpuSystemUs: total.system - cpu.system, lifetimeCpuUserUs: total.user, lifetimeCpuSystemUs: total.system };
    process.stdout.write(`{"id":${id},"marks":${JSON.stringify(marks)},"reply":${body}}\n`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
