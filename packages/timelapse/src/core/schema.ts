/**
 * Timelapse data schema v1: the logical shape `mount()` accepts, and its validator.
 *
 * Units: every `t` is Unix epoch seconds. Events are sorted ascending by `t`;
 * events with equal `t` keep commit order. See SCHEMA.md for the full contract
 * and for the packed wire form (packed.ts).
 *
 * This file is DOM-free and Node-free: both type-check lanes include it.
 */

export const SCHEMA_VERSION = 1 as const;

export type TimelapseAction = 'A' | 'M' | 'D';

export interface TimelapseEvent {
  t: number;
  path: string;
  action: TimelapseAction;
  author?: string;
  commit?: string;
}

export interface Milestone {
  t: number;
  label: string;
  href?: string;
}

export interface TrackPoint {
  t: number;
  value?: number;
  label?: string;
  href?: string;
  color?: string;
}

export interface Track {
  id: string;
  label: string;
  kind: 'markers' | 'heat';
  points: TrackPoint[];
}

/** Commit hash -> { key: value }. `setColorBy(key)` colors files by these values. */
export type Attributes = Record<string, Record<string, string>>;

export interface TimelapseMeta {
  title?: string;
  ref?: string;
  refDate?: number;
  source?: string;
}

export interface TimelapseData {
  schemaVersion: 1;
  meta?: TimelapseMeta;
  /** Sorted ascending by t; ties keep commit order. */
  events: TimelapseEvent[];
  milestones?: Milestone[];
  tracks?: Track[];
  attributes?: Attributes;
}

export type ValidationError = { path: string; message: string };

export type ValidationResult = { ok: true; data: TimelapseData } | { ok: false; errors: ValidationError[] };

/** Validation stops collecting after this many errors. */
export const MAX_VALIDATION_ERRORS = 20;

const ACTIONS: ReadonlySet<string> = new Set(['A', 'M', 'D']);
const TRACK_KINDS: ReadonlySet<string> = new Set(['markers', 'heat']);

class ErrorSink {
  readonly errors: ValidationError[] = [];
  get full(): boolean {
    return this.errors.length >= MAX_VALIDATION_ERRORS;
  }
  add(path: string, message: string): void {
    if (!this.full) this.errors.push({ path, message });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function checkTime(sink: ErrorSink, path: string, value: unknown): void {
  if (!isValidTime(value)) sink.add(path, 'must be a finite number of 0 or more (epoch seconds)');
}

function checkOptionalString(sink: ErrorSink, path: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'string') sink.add(path, 'must be a string when present');
}

function checkRequiredString(sink: ErrorSink, path: string, value: unknown): void {
  if (typeof value !== 'string') sink.add(path, 'must be a string');
}

function checkMeta(sink: ErrorSink, meta: unknown): void {
  if (meta === undefined) return;
  if (!isRecord(meta)) {
    sink.add('meta', 'must be an object when present');
    return;
  }
  checkOptionalString(sink, 'meta.title', meta.title);
  checkOptionalString(sink, 'meta.ref', meta.ref);
  checkOptionalString(sink, 'meta.source', meta.source);
  if (meta.refDate !== undefined) checkTime(sink, 'meta.refDate', meta.refDate);
}

function checkEvents(sink: ErrorSink, events: unknown): void {
  if (!Array.isArray(events)) {
    sink.add('events', 'must be an array');
    return;
  }
  let previousT = -Infinity;
  for (let i = 0; i < events.length && !sink.full; i++) {
    const base = `events[${i}]`;
    const event: unknown = events[i];
    if (!isRecord(event)) {
      sink.add(base, 'must be an object');
      continue;
    }
    checkTime(sink, `${base}.t`, event.t);
    if (typeof event.path !== 'string' || event.path.length === 0) {
      sink.add(`${base}.path`, 'must be a non-empty string');
    } else if (event.path.startsWith('/')) {
      sink.add(`${base}.path`, 'must be relative (must not start with "/")');
    }
    if (typeof event.action !== 'string' || !ACTIONS.has(event.action)) {
      sink.add(`${base}.action`, 'must be one of "A", "M", "D"');
    }
    checkOptionalString(sink, `${base}.author`, event.author);
    checkOptionalString(sink, `${base}.commit`, event.commit);
    if (isValidTime(event.t)) {
      if (event.t < previousT) sink.add(`${base}.t`, 'events must be sorted ascending by t');
      previousT = event.t;
    }
  }
}

function checkMilestones(sink: ErrorSink, milestones: unknown): void {
  if (milestones === undefined) return;
  if (!Array.isArray(milestones)) {
    sink.add('milestones', 'must be an array when present');
    return;
  }
  for (let i = 0; i < milestones.length && !sink.full; i++) {
    const base = `milestones[${i}]`;
    const milestone: unknown = milestones[i];
    if (!isRecord(milestone)) {
      sink.add(base, 'must be an object');
      continue;
    }
    checkTime(sink, `${base}.t`, milestone.t);
    checkRequiredString(sink, `${base}.label`, milestone.label);
    checkOptionalString(sink, `${base}.href`, milestone.href);
  }
}

function checkTrackPoint(sink: ErrorSink, base: string, point: unknown): void {
  if (!isRecord(point)) {
    sink.add(base, 'must be an object');
    return;
  }
  checkTime(sink, `${base}.t`, point.t);
  if (point.value !== undefined && (typeof point.value !== 'number' || !Number.isFinite(point.value))) {
    sink.add(`${base}.value`, 'must be a finite number when present');
  }
  checkOptionalString(sink, `${base}.label`, point.label);
  checkOptionalString(sink, `${base}.href`, point.href);
  checkOptionalString(sink, `${base}.color`, point.color);
}

function checkTracks(sink: ErrorSink, tracks: unknown): void {
  if (tracks === undefined) return;
  if (!Array.isArray(tracks)) {
    sink.add('tracks', 'must be an array when present');
    return;
  }
  for (let i = 0; i < tracks.length && !sink.full; i++) {
    const base = `tracks[${i}]`;
    const track: unknown = tracks[i];
    if (!isRecord(track)) {
      sink.add(base, 'must be an object');
      continue;
    }
    checkRequiredString(sink, `${base}.id`, track.id);
    checkRequiredString(sink, `${base}.label`, track.label);
    if (typeof track.kind !== 'string' || !TRACK_KINDS.has(track.kind)) {
      sink.add(`${base}.kind`, 'must be "markers" or "heat"');
    }
    if (!Array.isArray(track.points)) {
      sink.add(`${base}.points`, 'must be an array');
      continue;
    }
    for (let j = 0; j < track.points.length && !sink.full; j++) {
      checkTrackPoint(sink, `${base}.points[${j}]`, track.points[j]);
    }
  }
}

function checkAttributes(sink: ErrorSink, attributes: unknown): void {
  if (attributes === undefined) return;
  if (!isRecord(attributes)) {
    sink.add('attributes', 'must be an object when present');
    return;
  }
  for (const [hash, values] of Object.entries(attributes)) {
    if (sink.full) return;
    const base = `attributes[${JSON.stringify(hash)}]`;
    if (!isRecord(values)) {
      sink.add(base, 'must be an object of string values');
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string') sink.add(`${base}[${JSON.stringify(key)}]`, 'must be a string');
    }
  }
}

/**
 * Checks `value` against schema v1. Returns the value typed as `TimelapseData`
 * when it passes, or at most MAX_VALIDATION_ERRORS errors, each naming the
 * offending field with a path such as `events[3].t`.
 */
export function validateTimelapseData(value: unknown): ValidationResult {
  const sink = new ErrorSink();
  if (!isRecord(value)) {
    sink.add('', 'must be an object');
    return { ok: false, errors: sink.errors };
  }
  if (value.schemaVersion !== SCHEMA_VERSION) sink.add('schemaVersion', `must be ${SCHEMA_VERSION}`);
  checkMeta(sink, value.meta);
  checkEvents(sink, value.events);
  checkMilestones(sink, value.milestones);
  checkTracks(sink, value.tracks);
  checkAttributes(sink, value.attributes);
  if (sink.errors.length > 0) return { ok: false, errors: sink.errors };
  return { ok: true, data: value as unknown as TimelapseData };
}

/** Thrown when timelapse data fails validation. `errors` lists each offending field. */
export class TimelapseDataError extends Error {
  readonly errors: ValidationError[];
  constructor(errors: ValidationError[]) {
    const summary = errors
      .slice(0, 3)
      .map((e) => `${e.path || '(root)'}: ${e.message}`)
      .join('; ');
    super(`Invalid timelapse data (${errors.length} error${errors.length === 1 ? '' : 's'}): ${summary}`);
    this.name = 'TimelapseDataError';
    this.errors = errors;
  }
}
