/**
 * Compute event log (PAN-5841).
 *
 * `<OVERDECK_HOME>/costs/compute-events.jsonl` holds one JSON line per Fly machine lifecycle change or owner
 * assignment. The log is append-only: nothing rewrites or truncates it, and dollars are derived on read
 * (compute-cost.ts), never stored.
 *
 * Any process may append to it: the dashboard, the deacon child and the CLI all act on Fly machines. Each line is
 * written with one appendFile call, so appends from separate processes do not interleave within a line.
 *
 * It never touches overdeck.db, because the deacon child and the CLI must not open the database for writing.
 * Keep the imports to Node built-ins and ../paths.js: fly-api.ts imports this module, so importing fly-api (even
 * as a type) would make a cycle.
 */

import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getOverdeckHome } from '../paths.js';

export type ComputeProvider = 'fly-machine'; // #5896 adds 'fly-sprite'
export type ComputeLifecycleKind = 'created' | 'started' | 'stopped' | 'suspended' | 'destroyed';
export type ComputeEventKind = ComputeLifecycleKind | 'assigned';
export type ComputeEventSource = 'action' | 'observed';

export interface ComputeGuest {
  cpuKind: string;
  cpus: number;
  memoryMb: number;
}

export interface ComputeEvent {
  /** 1-based line number in the log; the tie-break after ts. */
  id: number;
  provider: ComputeProvider;
  appName: string;
  machineId: string;
  machineName: string | null;
  kind: ComputeEventKind;
  region: string | null;
  guest: ComputeGuest | null;
  issueId: string | null;
  source: ComputeEventSource;
  ts: number;
  recordedAt: number;
}

export type NewComputeEvent = Omit<ComputeEvent, 'id' | 'recordedAt'> & { recordedAt?: number };

/** What FlyApiClient reports after a successful lifecycle call (defined here so compute-events never imports fly-api). */
export interface FlyLifecycleAction {
  kind: 'created' | 'started' | 'stopped' | 'destroyed';
  appName: string;
  machineId: string;
  machineName: string | null;
  region: string | null;
  guest: ComputeGuest | null;
  at: number;
}

const PROVIDERS: ReadonlySet<string> = new Set<ComputeProvider>(['fly-machine']);
const KINDS: ReadonlySet<string> = new Set<ComputeEventKind>([
  'created',
  'started',
  'stopped',
  'suspended',
  'destroyed',
  'assigned',
]);
const SOURCES: ReadonlySet<string> = new Set<ComputeEventSource>(['action', 'observed']);

export function computeEventsPath(): string {
  return join(getOverdeckHome(), 'costs', 'compute-events.jsonl');
}

/** Append one event as one line. Throws on I/O errors; callers decide how to log. */
export async function appendComputeEvent(event: NewComputeEvent): Promise<void> {
  const path = computeEventsPath();
  await mkdir(dirname(path), { recursive: true });
  const line = JSON.stringify({ v: 1, ...event, recordedAt: event.recordedAt ?? Date.now() });
  await appendFile(path, line + '\n', 'utf8');
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseGuest(value: unknown): ComputeGuest | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const guest = value as Record<string, unknown>;
  if (typeof guest.cpuKind !== 'string' || !isFinitePositive(guest.cpus) || !isFinitePositive(guest.memoryMb)) {
    return undefined;
  }
  return { cpuKind: guest.cpuKind, cpus: guest.cpus, memoryMb: guest.memoryMb };
}

function parseLine(line: string, id: number): ComputeEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.provider !== 'string' || !PROVIDERS.has(r.provider)) return null;
  if (!isNonEmptyString(r.appName) || !isNonEmptyString(r.machineId)) return null;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) return null;
  if (typeof r.source !== 'string' || !SOURCES.has(r.source)) return null;
  if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) return null;
  const guest = parseGuest(r.guest);
  if (guest === undefined) return null;
  if (!isStringOrNull(r.issueId) || !isStringOrNull(r.machineName) || !isStringOrNull(r.region)) return null;
  const recordedAt = typeof r.recordedAt === 'number' && Number.isFinite(r.recordedAt) ? r.recordedAt : r.ts;
  return {
    id,
    provider: r.provider as ComputeProvider,
    appName: r.appName,
    machineId: r.machineId,
    machineName: r.machineName,
    kind: r.kind as ComputeEventKind,
    region: r.region,
    guest,
    issueId: r.issueId,
    source: r.source as ComputeEventSource,
    ts: r.ts,
    recordedAt,
  };
}

/**
 * Every valid event, sorted by ts, then id (file order). A line that does not parse or fails validation is skipped,
 * because a crash can truncate the file mid-line (PAN-2623).
 */
function parseEvents(text: string): ComputeEvent[] {
  const events: ComputeEvent[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    const event = parseLine(line, i + 1);
    if (event) events.push(event);
  }
  return events.sort((a, b) => a.ts - b.ts || a.id - b.id);
}

/** A missing log reads as no events; every other read error is thrown. */
function noLogYet(err: unknown): ComputeEvent[] {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
  throw err;
}

/**
 * Read every event, blocking.
 *
 * Synchronous: its caller getCostsByIssueSnapshot runs synchronously in the dashboard database worker. The log
 * stays small, about one line per lifecycle change. Code on the server's event loop uses readComputeEventsAsync.
 */
export function readComputeEvents(): ComputeEvent[] {
  let text: string;
  try {
    text = readFileSync(computeEventsPath(), 'utf8');
  } catch (err) {
    return noLogYet(err);
  }
  return parseEvents(text);
}

/** The same events without blocking, for code on the dashboard server's event loop. */
export async function readComputeEventsAsync(): Promise<ComputeEvent[]> {
  let text: string;
  try {
    text = await readFile(computeEventsPath(), 'utf8');
  } catch (err) {
    return noLogYet(err);
  }
  return parseEvents(text);
}

/** Append the `action` event for a successful FlyApiClient lifecycle call. */
export async function recordFlyLifecycleAction(action: FlyLifecycleAction): Promise<void> {
  await appendComputeEvent({
    provider: 'fly-machine',
    appName: action.appName,
    machineId: action.machineId,
    machineName: action.machineName,
    kind: action.kind,
    region: action.region,
    guest: action.guest,
    issueId: null,
    source: 'action',
    ts: action.at,
  });
}

/**
 * Record an issue as a machine's owner. The append is unconditional; the reader applies "first assignment wins"
 * (compute-cost.ts).
 */
export async function recordComputeOwner(input: {
  provider: ComputeProvider;
  appName: string;
  machineId: string;
  issueId: string;
  ts?: number;
}): Promise<void> {
  await appendComputeEvent({
    provider: input.provider,
    appName: input.appName,
    machineId: input.machineId,
    machineName: null,
    kind: 'assigned',
    region: null,
    guest: null,
    issueId: input.issueId.toUpperCase(),
    source: 'action',
    ts: input.ts ?? Date.now(),
  });
}
