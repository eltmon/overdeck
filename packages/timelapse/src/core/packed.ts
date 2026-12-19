/**
 * The packed wire form of schema v1 (`format: "overdeck-timelapse-packed"`).
 *
 * It stores each path and author once, groups the events of one commit into
 * one entry, and stores commit times as deltas. `unpack(pack(x))` deep-equals
 * `x` for valid data, except that an empty-string `author` or `commit` reads
 * back as absent. See SCHEMA.md.
 *
 * This file is DOM-free and Node-free: both type-check lanes include it.
 */

import type { Attributes, Milestone, TimelapseAction, TimelapseData, TimelapseEvent, TimelapseMeta, Track, ValidationError } from './schema.js';
import { SCHEMA_VERSION } from './schema.js';

export const PACKED_FORMAT = 'overdeck-timelapse-packed' as const;

/** `[dt, authorIndex, hash, changes]`: dt is this commit's t minus the previous commit's t (the first commit holds its absolute t). */
export type PackedCommit = [dt: number, authorIndex: number, hash: string, changes: number[]];

export interface PackedTimelapseData {
  format: typeof PACKED_FORMAT;
  schemaVersion: 1;
  meta?: TimelapseMeta;
  /** Unique paths, first-seen order. */
  paths: string[];
  /** Unique author names, first-seen order. "" means no author. */
  authors: string[];
  /** Each change is `pathIndex * 4 + code`, with code A=0, M=1, D=2. */
  commits: PackedCommit[];
  milestones?: Milestone[];
  tracks?: Track[];
  attributes?: Attributes;
}

const ACTION_CODES: Record<TimelapseAction, number> = { A: 0, M: 1, D: 2 };
const CODE_ACTIONS: readonly TimelapseAction[] = ['A', 'M', 'D'];

class Interner {
  readonly values: string[] = [];
  private readonly index = new Map<string, number>();
  intern(value: string): number {
    let i = this.index.get(value);
    if (i === undefined) {
      i = this.values.length;
      this.values.push(value);
      this.index.set(value, i);
    }
    return i;
  }
}

/** Copies the optional top-level fields that both forms share, omitting absent ones. */
function copyExtras(
  from: Pick<TimelapseData, 'milestones' | 'tracks' | 'attributes'>,
  to: Pick<TimelapseData, 'milestones' | 'tracks' | 'attributes'>,
): void {
  if (from.milestones !== undefined) to.milestones = from.milestones;
  if (from.tracks !== undefined) to.tracks = from.tracks;
  if (from.attributes !== undefined) to.attributes = from.attributes;
}

/**
 * Encodes schema v1 as the packed form. Consecutive events with the same
 * `(t, commit, author)` become one commit entry; events without a commit are
 * grouped by `(t, author)` under hash "".
 */
export function pack(data: TimelapseData): PackedTimelapseData {
  const paths = new Interner();
  const authors = new Interner();
  const commits: PackedCommit[] = [];
  let current: PackedCommit | undefined;
  let currentT = 0;
  let currentAuthor = '';
  let previousT = 0;

  for (const event of data.events) {
    const author = event.author ?? '';
    const hash = event.commit ?? '';
    if (current === undefined || event.t !== currentT || hash !== current[2] || author !== currentAuthor) {
      const dt = commits.length === 0 ? event.t : event.t - previousT;
      current = [dt, authors.intern(author), hash, []];
      commits.push(current);
      previousT = event.t;
      currentT = event.t;
      currentAuthor = author;
    }
    current[3].push(paths.intern(event.path) * 4 + ACTION_CODES[event.action]);
  }

  const packed: PackedTimelapseData = {
    format: PACKED_FORMAT,
    schemaVersion: SCHEMA_VERSION,
    paths: paths.values,
    authors: authors.values,
    commits,
  };
  if (data.meta !== undefined) packed.meta = data.meta;
  copyExtras(data, packed);
  return packed;
}

/** Decodes the packed form back into schema v1. Throws on a change code or index that the tables do not cover. */
export function unpack(packed: PackedTimelapseData): TimelapseData {
  const events: TimelapseEvent[] = [];
  let t = 0;
  for (let i = 0; i < packed.commits.length; i++) {
    const [dt, authorIndex, hash, changes] = packed.commits[i];
    t = i === 0 ? dt : t + dt;
    const author = packed.authors[authorIndex];
    if (author === undefined) throw new RangeError(`commits[${i}]: author index ${authorIndex} is out of range`);
    for (const change of changes) {
      const path = packed.paths[Math.floor(change / 4)];
      const action = CODE_ACTIONS[change % 4];
      if (path === undefined || action === undefined) throw new RangeError(`commits[${i}]: change ${change} is out of range`);
      const event: TimelapseEvent = { t, path, action };
      if (author !== '') event.author = author;
      if (hash !== '') event.commit = hash;
      events.push(event);
    }
  }
  const data: TimelapseData = { schemaVersion: SCHEMA_VERSION, events };
  if (packed.meta !== undefined) data.meta = packed.meta;
  copyExtras(packed, data);
  return data;
}

/** True when `value` carries the packed form's format marker. */
export function isPacked(value: unknown): value is PackedTimelapseData {
  return typeof value === 'object' && value !== null && (value as { format?: unknown }).format === PACKED_FORMAT;
}

/** Top-level checks the decoder relies on: the schema version and the three table arrays. Empty arrays are valid. */
export function packedEnvelopeErrors(packed: PackedTimelapseData): ValidationError[] {
  const errors: ValidationError[] = [];
  const value = packed as unknown as Record<string, unknown>;
  if (value.schemaVersion !== SCHEMA_VERSION) errors.push({ path: 'schemaVersion', message: `must be ${SCHEMA_VERSION}` });
  for (const key of ['paths', 'authors', 'commits'] as const) {
    if (!Array.isArray(value[key])) errors.push({ path: key, message: 'must be an array' });
  }
  return errors;
}
