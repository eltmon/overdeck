/**
 * Session Vault settlement (PAN-2609): PRD "Settlement", decisions P-5, P-6.
 *
 * One settlement moves the lines a native transcript gained since the last
 * settlement into the vault:
 *
 *   1. skip excluded sessions;
 *   2. split the live file into settleable lines and run the continuity
 *      check against the saved tail (`noop` / `append` / `diverged`);
 *   3. scan the new lines for secrets: any hit blocks and writes nothing;
 *   4. split into chunks, encode, `putObjects`;
 *   5. append a settlement entry (human turns, cwd state), recompute the VIEW
 *      when a compaction boundary appeared, then `casRef` the record;
 *   6. advance the machine-local index only after the ref is written.
 *
 * The first settlement mints the `vaultId` and a segment owned by this
 * machine. If the record's owner is no longer this machine (P-6), the new
 * lines are saved as a fork record owned here whose parent is the last version
 * this machine settled; the original record is left untouched. A
 * `VaultOfflineError` anywhere yields `offline` and leaves the local index
 * where it was, so nothing is half-saved.
 *
 * PAN-4329: when the transcript has a cwd, each settlement also captures a WIP
 * code snapshot (`wip-capture.ts`) per `SettleOptions.wip` and stores it on
 * the new settlement. A forced capture on a `noop` replaces the latest
 * settlement's `wip` in place (D-2) and only on a record this machine owns
 * (D-3). A capture never blocks the transcript: failures become skips.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { ensureEnvironmentIdentity } from '../environment-identity.js';
import { readVaultConfig, type VaultConfig } from './config.js';
import { EMPTY_TAIL, checkContinuity, splitSettleableLines, tailOf, type Tail } from './continuity.js';
import { readCwdState } from './cwd-state.js';
import { isExcluded } from './exclude.js';
import {
  decodeChunk,
  encodeChunk,
  encryptRef,
  isTombstone,
  readSessionRecord,
  refName,
  splitIntoChunks,
  type SessionRecord,
  type Settlement,
} from './format.js';
import type { VaultSubkeys } from './identity.js';
import { getOwned, setOwnedTail, type OwnedEntry } from './local-index.js';
import { scanNewLines, type SecretHit } from './secrets.js';
import { VaultOfflineError, type VaultStore } from './store/types.js';
import { countHumanTurns, isHumanTurn, type TurnHarness } from './turns.js';
import { captureWip, latestWipEntry, pruneWipEntries, type WipCaptureResult, type WipMode } from './wip-capture.js';

export const MAX_SETTLEMENTS_KEPT = 500;

export interface SettleOptions {
  nativePath: string;
  harness: string;
  store: VaultStore;
  keys: VaultSubkeys;
  /** Defaults to `readVaultConfig()`. */
  config?: VaultConfig;
  /** Overrides the session id derived from the transcript. */
  nativeSessionId?: string;
  now?: () => Date;
  /** WIP code-snapshot capture mode (PAN-4329 D-1). Default `'auto'`. */
  wip?: WipMode;
  /** Title for a record this settle mints (PAN-4647); ignored when the record already exists or is forked. */
  recordTitle?: string;
  /**
   * Where the settled tail of `nativePath` is read and written. Default: the
   * machine-local vault index. A Pull here transfer (PAN-4650) settles into a
   * fresh store with an empty in-memory index, so it carries the whole
   * transcript and never moves the real vault's tail.
   */
  index?: SettleIndex;
}

export interface SettleIndex {
  getOwned(nativePath: string): Promise<OwnedEntry | null>;
  setOwnedTail(nativePath: string, entry: OwnedEntry): Promise<void>;
}

const LOCAL_INDEX: SettleIndex = { getOwned, setOwnedTail };

export type SettleResult =
  | { verdict: 'noop'; vaultId: string; wip?: WipCaptureResult }
  | {
      verdict: 'append';
      vaultId: string;
      /** Chunk ids written by this settlement. */
      chunks: string[];
      lines: number;
      version: number;
      /** Set when P-6 saved the lines as a fork of a record another machine now owns. */
      forkedFrom?: { vaultId: string; version: number };
      /** The WIP capture outcome; absent when the transcript has no cwd. */
      wip?: WipCaptureResult;
    }
  | { verdict: 'diverged'; vaultId: string; reason: string }
  | { verdict: 'blocked'; vaultId: string; hits: SecretHit[] }
  | { verdict: 'excluded'; vaultId: string | null }
  | { verdict: 'offline'; vaultId: string | null };

interface TranscriptFacts {
  cwd: string | null;
  nativeSessionId: string | null;
  model: string | null;
  title: string | null;
}

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function firstHumanText(lines: readonly string[], harness: string): string | null {
  for (const line of lines) {
    if (!isHumanTurn(line, harness as TurnHarness)) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const text = extractUserText(entry);
    if (text) return text.replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  return null;
}

function extractUserText(entry: Record<string, unknown>): string | null {
  const message = entry.message as { content?: unknown } | undefined;
  const content = message?.content ?? (entry.payload as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === 'object' ? (part as { text?: unknown }).text : undefined))
      .filter((value): value is string => typeof value === 'string')
      .join(' ');
    return text.length > 0 ? text : null;
  }
  return null;
}

/** Pull cwd, session id, model and a title out of the transcript's own lines. */
export function transcriptFacts(lines: readonly string[], harness: string): TranscriptFacts {
  const facts: TranscriptFacts = { cwd: null, nativeSessionId: null, model: null, title: null };
  for (const line of lines) {
    const entry = parseLine(line);
    if (!entry) continue;
    if (harness === 'codex') {
      const payload = entry.payload as Record<string, unknown> | undefined;
      if (entry.type === 'session_meta' && payload) {
        if (facts.cwd === null && typeof payload.cwd === 'string') facts.cwd = payload.cwd;
        const id = payload.id ?? payload.session_id;
        if (facts.nativeSessionId === null && typeof id === 'string') facts.nativeSessionId = id;
      }
      if (entry.type === 'turn_context' && payload && facts.model === null && typeof payload.model === 'string') {
        facts.model = payload.model;
      }
    } else {
      if (facts.cwd === null && typeof entry.cwd === 'string') facts.cwd = entry.cwd;
      if (facts.nativeSessionId === null && typeof entry.sessionId === 'string') facts.nativeSessionId = entry.sessionId;
      const message = entry.message as { model?: unknown } | undefined;
      if (facts.model === null && entry.type === 'assistant' && typeof message?.model === 'string') facts.model = message.model;
    }
    if (facts.cwd && facts.nativeSessionId && facts.model) break;
  }
  facts.title = firstHumanText(lines, harness);
  return facts;
}

/** True for the line that starts a new context window after compaction. */
export function isCompactionBoundary(line: string, harness: string): boolean {
  const entry = parseLine(line);
  if (!entry) return false;
  if (harness === 'claude-code') return entry.type === 'user' && entry.isCompactSummary === true;
  if (harness === 'codex') return entry.type === 'compacted';
  return false;
}

/** Total LOG lines of `record`: the last settlement's count, or a chunk walk for older records. */
export async function logLineCount(record: SessionRecord, store: VaultStore, keys: VaultSubkeys): Promise<number> {
  const last = record.settlements[record.settlements.length - 1];
  if (last && typeof last.logLines === 'number') return last.logLines;
  let total = 0;
  for (const id of record.log) {
    const bytes = await store.getObject(id);
    if (!bytes) throw new Error(`Vault chunk ${id} of record ${record.vaultId} is missing from the backend`);
    total += (await decodeChunk(bytes, id, keys)).lines.length;
  }
  return total;
}

async function readRecord(store: VaultStore, name: string, keys: VaultSubkeys) {
  const ref = await store.readRef(name);
  if (!ref) return { record: null, version: null };
  const value = await readSessionRecord(name, ref.value, keys);
  if (!value || isTombstone(value)) return { record: null, version: ref.version, tombstone: value !== null };
  return { record: value, version: ref.version };
}

/** The 1-based version at which this machine last settled `lineCount` lines. */
function versionAtLineCount(record: SessionRecord, lineCount: number): number {
  const index = record.settlements.findIndex((settlement) => settlement.lines === lineCount);
  if (index >= 0) return (record.settlementsArchive?.length ?? 0) + index + 1;
  return record.settlements.length + (record.settlementsArchive?.length ?? 0);
}

/** Chunk ids up to and including version `version` of `record` (P-7). */
export function logThroughVersion(record: SessionRecord, version: number): string[] {
  const archived = record.settlementsArchive?.length ?? 0;
  const settlement = record.settlements[version - 1 - archived];
  if (!settlement) return [...record.log];
  const end = record.log.indexOf(settlement.chunk);
  return end < 0 ? [...record.log] : record.log.slice(0, end + 1);
}

/**
 * This machine's position in `record` when it is ahead of `local`: a commit landed and its answer was lost.
 * It counts for the same native session, or when the live file has those lines.
 */
function landedTail(record: SessionRecord, environmentId: string, nativeSessionId: string, local: Tail, lines: string[]): Tail | null {
  let landed: Tail | null = null;
  for (const segment of record.segments) {
    if (segment.environmentId !== environmentId || segment.tail.lineCount <= (landed ?? local).lineCount) continue;
    if (segment.nativeSessionId === nativeSessionId || checkContinuity(segment.tail, lines).verdict !== 'diverged') landed = segment.tail;
  }
  return landed;
}

/** The same id for each attempt at one fork, so that an attempt finds the record of one whose answer was lost. */
function forkIdOf(...parts: Array<string | number>): string {
  const hex = createHash('sha256').update(JSON.stringify(['fork', ...parts])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function settle(options: SettleOptions): Promise<SettleResult> {
  const now = options.now ?? (() => new Date());
  const config = options.config ?? (await readVaultConfig());
  const { nativePath, harness, store, keys } = options;
  const wipMode = options.wip ?? 'auto';

  const index = options.index ?? LOCAL_INDEX;
  const owned = await index.getOwned(nativePath);
  const bytes = await readFile(nativePath);
  const { lines, consumedBytes } = splitSettleableLines(bytes);
  const facts = transcriptFacts(lines, harness);
  const nativeSessionId = options.nativeSessionId ?? facts.nativeSessionId ?? basename(nativePath, extname(nativePath));
  const cwd = facts.cwd;
  const cwdState = cwd ? await readCwdState(cwd) : null;
  const vaultId = owned?.vaultId ?? randomUUID();

  if (isExcluded({ cwd, gitOrigin: cwdState?.gitOrigin ?? null, nativeSessionId, vaultId }, config.exclude)) {
    return { verdict: 'excluded', vaultId: owned?.vaultId ?? null };
  }

  // Without a record there is nothing to append to: the vault was emptied, perhaps by another computer.
  const me = await ensureEnvironmentIdentity();
  const name = refName('record', vaultId, keys.K_ref);
  const current = owned ? await readRecord(store, name, keys) : { record: null, version: null };
  let tail: Tail = owned && current.version !== null ? owned.tail : EMPTY_TAIL;
  const ahead = current.record && landedTail(current.record, me.environmentId, nativeSessionId, tail, lines);
  if (ahead) {
    tail = ahead;
    await index.setOwnedTail(nativePath, { vaultId, harness, tail });
  }
  if (tail.byteOffset > bytes.length) {
    return { verdict: 'diverged', vaultId, reason: `live file is ${bytes.length} bytes but ${tail.byteOffset} were settled` };
  }
  const continuity = checkContinuity(tail, lines);
  if (continuity.verdict === 'noop') {
    if (wipMode !== 'force' || !owned || !cwd) return { verdict: 'noop', vaultId };
    return amendLatestWip({ vaultId, cwd, store, keys, config, now });
  }
  if (continuity.verdict === 'diverged') return { verdict: 'diverged', vaultId, reason: continuity.reason };

  const newLines = continuity.newLines;
  const hits = await scanNewLines([vaultId, nativePath], newLines, tail.lineCount + 1);
  if (hits.length > 0) return { verdict: 'blocked', vaultId, hits };

  try {
    const at = now().toISOString();

    // P-6: the record moved to another machine while we were offline.
    let target: { vaultId: string; name: string; record: SessionRecord; expectedVersion: string | null };
    let forkedFrom: { vaultId: string; version: number } | undefined;
    if (current.record && current.record.owner.environmentId !== me.environmentId) {
      const parentVersion = versionAtLineCount(current.record, tail.lineCount);
      // Not the version: when the parent has no settlement with these lines, that is its last one, which moves
      // when the other computer saves.
      const forkId = forkIdOf(vaultId, tail.lineCount, me.environmentId, nativePath);
      const forkName = refName('record', forkId, keys.K_ref);
      if ((await readRecord(store, forkName, keys)).record) {
        await index.setOwnedTail(nativePath, { vaultId: forkId, harness, tail });
        return await settle(options);
      }
      forkedFrom = { vaultId, version: parentVersion };
      target = {
        vaultId: forkId,
        name: forkName,
        expectedVersion: null,
        record: {
          ...current.record,
          vaultId: forkId,
          owner: { environmentId: me.environmentId, label: me.label },
          nativeSessionId,
          title: `${current.record.title} (continued on ${me.label})`,
          log: logThroughVersion(current.record, parentVersion),
          parent: { vaultId, version: parentVersion },
          segments: [{ environmentId: me.environmentId, nativeSessionId, logStart: 0, prefix: null, tail }],
          settlements: current.record.settlements.filter((settlement) => settlement.lines <= tail.lineCount),
          lineage: [],
          createdAt: at,
          updatedAt: at,
        },
      };
    } else if (current.record) {
      target = { vaultId, name, record: current.record, expectedVersion: current.version };
    } else {
      if (owned && current.version !== null) {
        // Our record was tombstoned or replaced by something we cannot read: treat as excluded.
        return { verdict: 'excluded', vaultId };
      }
      target = {
        vaultId,
        name,
        expectedVersion: null,
        record: {
          v: 1,
          type: 'session',
          vaultId,
          owner: { environmentId: me.environmentId, label: me.label },
          harness,
          nativeSessionId,
          title: options.recordTitle ?? facts.title ?? basename(nativePath),
          model: facts.model,
          project: cwd ? basename(cwd) : null,
          cwd: cwd ?? '',
          gitOrigin: cwdState?.gitOrigin ?? null,
          log: [],
          view: { fromChunk: 0, fromLine: 0 },
          parent: null,
          segments: [{ environmentId: me.environmentId, nativeSessionId, logStart: 0, prefix: null, tail }],
          settlements: [],
          lineage: [],
          tombstone: false,
          createdAt: at,
          updatedAt: at,
          endedAt: null,
        },
      };
    }

    // Chunks.
    const groups = splitIntoChunks(newLines, config.maxChunkBytes);
    const encoded = await Promise.all(groups.map((group) => encodeChunk(group, keys)));
    await store.putObjects(encoded.map((chunk) => ({ id: chunk.id, bytes: chunk.bytes })));

    // Record update.
    const record = target.record;
    const previousLogLines = await logLineCount(record, store, keys);
    const firstNewChunk = record.log.length;
    record.log = [...record.log, ...encoded.map((chunk) => chunk.id)];
    groups.forEach((group, chunkIndex) => {
      group.forEach((line, lineIndex) => {
        if (isCompactionBoundary(line, harness)) {
          record.view = { fromChunk: firstNewChunk + chunkIndex, fromLine: lineIndex };
        }
      });
    });
    const newTail = tailOf(lines, consumedBytes);
    const settlement: Settlement = {
      at,
      chunk: encoded[encoded.length - 1]!.id,
      turn: countHumanTurns(lines, harness as TurnHarness),
      lines: lines.length,
      logLines: previousLogLines + newLines.length,
      cwdState,
    };
    const wip = cwd
      ? await captureWip({
          cwd,
          vaultId: target.vaultId,
          mode: wipMode,
          previous: latestWipEntry(record.settlements),
          store,
          keys,
          maxBytes: config.wipMaxBytes,
          now,
        })
      : undefined;
    if (wip?.status === 'captured' || wip?.status === 'skipped') settlement.wip = wip.wip;
    record.settlements = [...record.settlements, settlement];
    if (wip?.status === 'captured') record.settlements = pruneWipEntries(record.settlements);
    if (record.settlements.length > MAX_SETTLEMENTS_KEPT) {
      const overflow = record.settlements.splice(0, record.settlements.length - MAX_SETTLEMENTS_KEPT);
      const archive = await encodeChunk(overflow.map((entry) => JSON.stringify(entry)), keys);
      await store.putObjects([{ id: archive.id, bytes: archive.bytes }]);
      record.settlementsArchive = [...(record.settlementsArchive ?? []), archive.id];
    }
    const mine = record.segments.findIndex((segment) => segment.environmentId === me.environmentId);
    if (mine >= 0) record.segments[mine] = { ...record.segments[mine]!, nativeSessionId, tail: newTail };
    else record.segments.push({ environmentId: me.environmentId, nativeSessionId, logStart: tail.lineCount, prefix: null, tail: newTail });
    record.updatedAt = at;
    record.tombstone = false;

    // Its id has to be known here before it can land, or the next save would make a second record.
    if (!owned) await index.setOwnedTail(nativePath, { vaultId, harness, tail: EMPTY_TAIL });
    const result = await store.casRef(target.name, target.expectedVersion, await encryptRef(target.name, record, keys));
    if (result === 'conflict') {
      // Re-read: a push that was rejected after the remote had already taken
      // our value shows up as a conflict. If the backend now carries exactly
      // this machine's new tail, the settlement landed and the local index
      // must advance, or the next run would append the same lines again.
      const landed = await readRecord(store, target.name, keys);
      const mine = landed.record?.segments.find((segment) => segment.environmentId === me.environmentId);
      const sameTail = mine
        && mine.tail.lineCount === newTail.lineCount
        && mine.tail.byteOffset === newTail.byteOffset
        && mine.tail.lastHashes.join(',') === newTail.lastHashes.join(',');
      if (landed.record && sameTail && landed.record.owner.environmentId === me.environmentId) {
        await index.setOwnedTail(nativePath, { vaultId: target.vaultId, harness, tail: newTail });
        const landedVersion = (landed.record.settlementsArchive?.length ?? 0) + landed.record.settlements.length;
        return {
          verdict: 'append',
          vaultId: target.vaultId,
          chunks: encoded.map((chunk) => chunk.id),
          lines: newLines.length,
          version: landedVersion,
          ...(forkedFrom ? { forkedFrom } : {}),
          ...(wip ? { wip } : {}),
        };
      }
      if (landed.record && landedTail(landed.record, me.environmentId, nativeSessionId, tail, lines)) {
        // An earlier commit landed without an answer, and our view of the backend was older than it.
        return await settle(options);
      }
      // Someone else changed the record between our read and write; report it
      // as divergence so the next run re-reads and forks if needed.
      return { verdict: 'diverged', vaultId: target.vaultId, reason: 'record changed on the backend during settlement' };
    }
    await index.setOwnedTail(nativePath, { vaultId: target.vaultId, harness, tail: newTail });
    const version = (record.settlementsArchive?.length ?? 0) + record.settlements.length;
    return {
      verdict: 'append',
      vaultId: target.vaultId,
      chunks: encoded.map((chunk) => chunk.id),
      lines: newLines.length,
      version,
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(wip ? { wip } : {}),
    };
  } catch (error) {
    if (error instanceof VaultOfflineError) return { verdict: 'offline', vaultId: owned?.vaultId ?? null };
    throw error;
  }
}

/**
 * D-2: the transcript did not grow, but a forced capture was asked for. When
 * this machine owns the record (D-3), replace the latest settlement's `wip`
 * in place: no new settlement, so versions are unchanged. A CAS conflict drops
 * the update; the next trigger retries.
 */
async function amendLatestWip(options: {
  vaultId: string;
  cwd: string;
  store: VaultStore;
  keys: VaultSubkeys;
  config: VaultConfig;
  now: () => Date;
}): Promise<SettleResult> {
  const { vaultId, cwd, store, keys, config, now } = options;
  try {
    const me = await ensureEnvironmentIdentity();
    const name = refName('record', vaultId, keys.K_ref);
    const current = await readRecord(store, name, keys);
    const record = current.record;
    if (!record || record.owner.environmentId !== me.environmentId || record.settlements.length === 0) {
      return { verdict: 'noop', vaultId };
    }
    const wip = await captureWip({
      cwd,
      vaultId,
      mode: 'force',
      previous: latestWipEntry(record.settlements),
      store,
      keys,
      maxBytes: config.wipMaxBytes,
      now,
    });
    if (wip.status !== 'captured' && wip.status !== 'skipped') return { verdict: 'noop', vaultId, wip };
    const last = record.settlements.length - 1;
    record.settlements = [...record.settlements];
    record.settlements[last] = { ...record.settlements[last]!, wip: wip.wip };
    if (wip.status === 'captured') record.settlements = pruneWipEntries(record.settlements);
    const written = await store.casRef(name, current.version, await encryptRef(name, record, keys));
    return written === 'ok' ? { verdict: 'noop', vaultId, wip } : { verdict: 'noop', vaultId };
  } catch (error) {
    if (error instanceof VaultOfflineError) return { verdict: 'offline', vaultId };
    throw error;
  }
}
