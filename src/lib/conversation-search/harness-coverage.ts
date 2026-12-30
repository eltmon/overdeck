/**
 * What conversation search has not searched yet, per harness (PAN-2649 FR-8).
 *
 * In memory, beside `health.ts`: the sweep says which transcripts exist and which
 * have no cursor, then each indexed file reports how it went. A stopped watcher
 * clears it, so with search off nothing is reported.
 */
import { getRuntimeBehavior, KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';

import { harnessOfTranscript, transcriptFoldersOf, type DiscoveredTranscript } from './transcript-sources.js';

type FileState = 'indexed' | 'pending' | 'failed';

export interface HarnessCoverage {
  harness: RuntimeName;
  /** Transcripts found. */
  files: number;
  indexed: number;
  /** Why the harness is not fully searched; null when it is, or when it has no transcript. */
  reason: 'pending' | 'unreadable' | 'failed' | null;
  /** The transcripts that `reason` is about; 0 for a folder that cannot be read. */
  affected: number;
}

/** What a search answer says beside its hits. */
export interface MissingHarnesses {
  text: string;
  missing: HarnessCoverage[];
}

/** One line of the settings card. */
export interface HarnessIndexState {
  harness: RuntimeName;
  name: string;
  folders: string[];
  /** "12 of 12 indexed", or why the harness is not fully searched. */
  state: string;
  missing: boolean;
}

const HARNESSES = [...KNOWN_HARNESSES] as RuntimeName[];

/** Null until a sweep has looked for transcripts. */
let files: Map<string, { harness: RuntimeName; state: FileState }> | null = null;
let unreadable: ReadonlySet<RuntimeName> = new Set();
/** Files whose harness is being looked up, with their newest state. */
const resolving = new Map<string, FileState>();
/** Index runs that have not ended. `stale`: the file was deleted meanwhile. */
const running = new Set<{ filePath: string; stale: boolean }>();

/**
 * A sweep found these transcripts. A file that was indexed or failed before stays so: a file without
 * a complete line never gets a cursor, and a full reindex starts with an empty coverage.
 */
export function beginHarnessCoverage(sweep: {
  transcripts: readonly DiscoveredTranscript[];
  unreadable: ReadonlySet<RuntimeName>;
  withoutCursor: readonly string[];
}): void {
  const pending = new Set(sweep.withoutCursor);
  const before = files;
  files = new Map(sweep.transcripts.map(({ path, harness }) => {
    const known = before?.get(path)?.state;
    const state: FileState = known && known !== 'pending' ? known : pending.has(path) ? 'pending' : 'indexed';
    return [path, { harness, state }];
  }));
  unreadable = sweep.unreadable;
}

/**
 * Call it when the indexing of a file starts, and its answer with how that went (null: not read).
 * The result of a file that was deleted meanwhile is dropped.
 */
export function trackTranscriptCoverage(filePath: string): (state: 'indexed' | 'failed' | null) => void {
  const run = { filePath, stale: false };
  running.add(run);
  return (state) => {
    running.delete(run);
    if (state && !run.stale) recordTranscriptCoverage(filePath, state);
  };
}

/**
 * How an indexed file went. It never holds up the indexing: the harness of a file
 * no sweep has seen is looked up in the background, and counts once it is known.
 */
export function recordTranscriptCoverage(filePath: string, state: 'indexed' | 'failed'): void {
  if (!files) return;
  const known = files.get(filePath);
  if (known) {
    known.state = state;
    resolving.delete(filePath); // An older result must not overwrite this one.
    return;
  }
  const started = resolving.has(filePath);
  resolving.set(filePath, state);
  if (started) return;
  void harnessOfTranscript(filePath).catch(() => null).then((harness) => {
    // Gone when the file was deleted or the search stopped meanwhile.
    const latest = resolving.get(filePath);
    resolving.delete(filePath);
    if (harness && latest) files?.set(filePath, { harness, state: latest });
  });
}

export function forgetTranscriptCoverage(filePath: string): void {
  for (const run of running) if (run.filePath === filePath) run.stale = true;
  files?.delete(filePath);
  resolving.delete(filePath);
}

export function resetHarnessCoverage(): void {
  files = null;
  resolving.clear();
  unreadable = new Set();
}

/** Every harness, in the order of `KNOWN_HARNESSES`; null until a sweep has looked. */
export function getHarnessCoverage(): HarnessCoverage[] | null {
  if (!files) return null;
  const counts = new Map(HARNESSES.map((harness) => [harness, { indexed: 0, pending: 0, failed: 0 }]));
  for (const { harness, state } of files.values()) counts.get(harness)![state] += 1;
  return [...counts].map(([harness, { indexed, pending, failed }]) => {
    const reason = unreadable.has(harness) ? 'unreadable' : pending > 0 ? 'pending' : failed > 0 ? 'failed' : null;
    return { harness, files: indexed + pending + failed, indexed, reason, affected: reason === 'pending' ? pending : reason === 'failed' ? failed : 0 };
  });
}

const count = (value: number): string => value.toLocaleString('en-US');
const nameOf = (harness: RuntimeName): string => getRuntimeBehavior(harness).displayName;

function reasonText({ reason, affected, files: found }: HarnessCoverage): string | null {
  switch (reason) {
    case 'unreadable': return "folder can't be read";
    case 'pending': return `${count(affected)} of ${count(found)} conversations still being indexed`;
    case 'failed': return `${count(affected)} ${affected === 1 ? 'conversation' : 'conversations'} could not be indexed`;
    case null: return null;
  }
}

/** The harnesses a search could not fully search, or null when there is none. */
export function missingHarnesses(): MissingHarnesses | null {
  const missing = (getHarnessCoverage() ?? []).filter(({ reason }) => reason !== null);
  if (missing.length === 0) return null;
  return { text: `Not fully searched: ${missing.map((row) => `${nameOf(row.harness)} (${reasonText(row)})`).join(', ')}.`, missing };
}

export function harnessIndexStates(): HarnessIndexState[] {
  const coverage = new Map(getHarnessCoverage()?.map((row) => [row.harness, row]));
  return HARNESSES.map((harness) => {
    const row = coverage.get(harness);
    const state = !row ? 'not checked yet'
      : reasonText(row) ?? (row.files === 0 ? 'no conversations found' : `${count(row.indexed)} of ${count(row.files)} indexed`);
    return { harness, name: nameOf(harness), folders: transcriptFoldersOf(harness), state, missing: row?.reason != null };
  });
}
