/**
 * Resource history route: `GET /api/resources/history/:range` for 1h, 24h and 7d.
 *
 * PAN-5847: samples go into one module-level store (`history-store.ts`) that
 * aggregates on ingest. Once `startResourceHistory()` has run, every 5-minute
 * bucket is appended, once a minute while open and again when it closes, to `<OVERDECK_HOME>/metrics/resources-history.jsonl`
 * (`history-persist.ts`) and loaded back at the next start, so a dashboard
 * reload keeps the 24h and 7d history. The file is compacted at load (when the
 * load dropped or deduped lines) and after every 288 closed buckets, but only after a
 * load in this process succeeded, so one read error cannot truncate the history.
 *
 * PAN-7055: memory and swap come from `recordHostMemorySample`, once per host
 * health reading. The snapshot tick records everything else after its Docker,
 * terminal-backend and cost reads, and those stall on a paging host.
 */
import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import type { HostMetricSample, HostMetricSignal } from '../../../../lib/system-health/types.js';
import { getSupervisedConversationByTmuxSession } from '../../../../lib/overdeck/conversations.js';
import type { StoredEvent } from '../../event-store.js';
import { jsonResponse } from '../../http-helpers.js';
import { EventStoreService } from '../../services/domain-services.js';
import { httpHandler } from '../http-handler.js';
import {
  createHistoryPersister,
  loadPersistedBuckets,
  resourceHistoryPath,
  type HistoryPersister,
} from './history-persist.js';
import {
  createResourceHistoryStore,
  type HistoryBucket,
  type HistoryMetric,
  type HistoryPoint,
  type HistoryRange,
  type ResourceHistorySample,
} from './history-store.js';

export type { HistoryRange, ResourceHistorySample } from './history-store.js';
export type ResourceHistoryPoint = HistoryPoint;

const RANGE_MS: Record<HistoryRange, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};
/** Resource annotations run about 215 a week; the category filter runs in SQL. */
const MAX_ANNOTATION_EVENTS = 500;
/** One day of 5-minute buckets between compactions. */
const CLOSES_PER_COMPACTION = 288;
const GIB = 1024 ** 3;
const RANGE_ERROR = 'range must be 1h, 24h or 7d';

/** PAN-5847: the structured owner of an annotation, resolved on the server. */
export interface ResourceHistoryAnnotationTarget {
  /** e.g. 'MIN-1169' */
  issueId: string | null;
  /** e.g. 'agent-min-1169', 'conv-20261126-5fcd' */
  agentId: string | null;
  /** e.g. '20261126-5fcd' */
  conversationName: string | null;
  /** e.g. 'java' */
  processLabel: string | null;
  pids: number[];
}

export interface ResourceHistoryAnnotation {
  ts: string;
  label: string;
  targetKind: string;
  targetId: string;
  target: ResourceHistoryAnnotationTarget;
}

/** Looks up a conversation's name by its agent id (`conv-…`); null when unknown. */
export type ConversationNameFor = (agentId: string) => string | null;

export interface ResourceHistoryResponse {
  range: HistoryRange;
  resolutionMs: number;
  /** Earliest point across all series, else now. */
  startedAt: string;
  /** Now. */
  endsAt: string;
  /** First sample this dashboard process recorded; a gap ending here is a restart. */
  bootedAt: string | null;
  series: Record<HistoryMetric, ResourceHistoryPoint[]>;
  /** Compatibility aliases: the same arrays as series.cpu, series.mem and series.cpuPsi. */
  cpu: ResourceHistoryPoint[];
  mem: ResourceHistoryPoint[];
  /** PAN-4311: CPU PSI `some avg60`; empty when PSI was never available. */
  cpuPsi: ResourceHistoryPoint[];
  annotations: ResourceHistoryAnnotation[];
}

let persister: HistoryPersister | null = null;
let startPromise: Promise<void> | null = null;
let loadSucceeded = false;
let closesSinceCompaction = 0;

function onBucketClosed(bucket: HistoryBucket): void {
  if (!persister) return;
  persister.append(bucket);
  closesSinceCompaction += 1;
  if (loadSucceeded && closesSinceCompaction >= CLOSES_PER_COMPACTION) {
    closesSinceCompaction = 0;
    persister.compact(store.closedBuckets());
  }
}

const store = createResourceHistoryStore({
  onBucketClosed,
  onBucketProgress: (bucket) => persister?.append(bucket),
});

export function isHistoryRange(value: string): value is HistoryRange {
  return value === '1h' || value === '24h' || value === '7d';
}

export function recordResourceHistorySample(sample: ResourceHistorySample): void {
  store.record(sample);
}

function signalValue(signal: HostMetricSignal<number> | undefined): number | null {
  return signal?.status === 'available' ? signal.value : null;
}

/**
 * PAN-7055: host-wide memory and swap from one host health reading. On macOS
 * available memory is Activity Monitor's sum, because `memory_pressure` counts
 * the pages apps are using as free. A reading without available memory adds nothing
 * for it, never 0.
 */
export function recordHostMemorySample(sample: HostMetricSample): void {
  const total = signalValue(sample.totalMemoryBytes);
  const available = signalValue(sample.platform === 'darwin' ? sample.unusedMemoryBytes : sample.availableMemoryBytes);
  const swapTotal = signalValue(sample.swapTotalBytes);
  const swapUsed = signalValue(sample.swapUsedBytes);
  if (available === null && swapUsed === null) return;
  store.record({
    memoryPercent: total && available !== null ? ((total - available) / total) * 100 : null,
    memoryAvailableGib: available === null ? null : available / GIB,
    swapPercent: swapTotal && swapUsed !== null ? (swapUsed / swapTotal) * 100 : null,
    swapUsedGib: swapUsed === null ? null : swapUsed / GIB,
  });
}

/** Clear the in-memory history and persistence state; never touches disk. */
export function resetResourceHistorySamples(): void {
  store.reset();
  persister = null;
  startPromise = null;
  loadSucceeded = false;
  closesSinceCompaction = 0;
}

/**
 * Load persisted buckets into the store and turn on persistence. Runs once per process; later calls return the first call's promise.
 */
export function startResourceHistory(): Promise<void> {
  if (startPromise) return startPromise;
  const activePersister = createHistoryPersister(resourceHistoryPath());
  persister = activePersister;
  startPromise = (async () => {
    const load = await loadPersistedBuckets(Date.now(), resourceHistoryPath());
    if (persister !== activePersister) return; // reset while loading
    store.loadBuckets(load.buckets);
    loadSucceeded = load.ok;
    if (load.ok && load.needsCompaction) {
      closesSinceCompaction = 0;
      activePersister.compact(store.closedBuckets());
    }
  })();
  return startPromise;
}

/** Resolves when every queued history write has landed (tests). */
export function flushResourceHistoryForTests(): Promise<void> {
  return persister?.flush() ?? Promise.resolve();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') return null;

  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const AGENT_ID_RE = /^(?:conv|agent|planning|review|test|uat)-[a-z0-9][a-z0-9-]*$/i;
const ISSUE_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const ISSUE_FROM_AGENT_RE = /^(?:agent|planning|review|test|uat)-([a-z][a-z0-9]*-\d+)(?:-|$)/i;

function defaultConversationNameFor(agentId: string): string | null {
  try {
    return getSupervisedConversationByTmuxSession(agentId)?.name ?? null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function finiteNumbers(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
    : [];
}

/** PAN-5847 §5.4: the first rule that yields a value wins, per field. */
export function resolveAnnotationTarget(
  details: Record<string, unknown>,
  conversationNameFor: ConversationNameFor = defaultConversationNameFor,
): ResourceHistoryAnnotationTarget {
  const targetKind = details['targetKind'];
  const targetId = nonEmptyString(details['targetId']);

  let agentId = nonEmptyString(details['attributedAgentId']);
  if (!agentId && targetKind === 'runaway-process' && targetId && AGENT_ID_RE.test(targetId)) agentId = targetId;

  const attributedIssueId = nonEmptyString(details['attributedIssueId']);
  let issueId: string | null = null;
  if (attributedIssueId && ISSUE_ID_RE.test(attributedIssueId)) issueId = attributedIssueId;
  else if (targetId && ISSUE_ID_RE.test(targetId)) issueId = targetId;
  else if (agentId) issueId = ISSUE_FROM_AGENT_RE.exec(agentId)?.[1]?.toUpperCase() ?? null;

  const conversationName = agentId?.startsWith('conv-')
    ? conversationNameFor(agentId) ?? agentId.slice(5)
    : null;

  let processLabel: string | null = null;
  let pids: number[] = [];
  if (targetKind === 'host-process') {
    const groups = details['processGroups'];
    const top = Array.isArray(groups) ? asRecord(groups[0]) : null;
    processLabel = nonEmptyString(top?.['label']);
    pids = finiteNumbers(top?.['pids']);
  } else if (targetKind === 'runaway-process') {
    const pgid = details['pgid'];
    if (typeof pgid === 'number' && Number.isFinite(pgid)) pids = [pgid];
  }

  return { issueId, agentId, conversationName, processLabel, pids };
}

function resourceAnnotationFromEvent(
  event: StoredEvent,
  range: HistoryRange,
  now: number,
  conversationNameFor: ConversationNameFor,
): { tsMs: number; annotation: ResourceHistoryAnnotation } | null {
  const eventTs = new Date(event.timestamp).getTime();
  if (!Number.isFinite(eventTs) || eventTs <= now - RANGE_MS[range] || eventTs > now) return null;

  const payload = asRecord(event.payload);
  const details = asRecord(payload?.['details']);
  if (details?.['category'] !== 'resources') return null;

  const targetKind = details['targetKind'];
  const targetId = details['targetId'];
  if (typeof targetKind !== 'string' || typeof targetId !== 'string') return null;

  const message = payload?.['message'];
  return {
    tsMs: eventTs,
    annotation: {
      ts: event.timestamp,
      label: typeof message === 'string' ? message : event.type,
      targetKind,
      targetId,
      target: resolveAnnotationTarget(details, conversationNameFor),
    },
  };
}

export function buildResourceHistoryResponse(
  range: HistoryRange,
  activityEvents: readonly StoredEvent[],
  now: number = Date.now(),
  conversationNameFor: ConversationNameFor = defaultConversationNameFor,
): ResourceHistoryResponse {
  const { resolutionMs, points } = store.series(range, now);

  let earliest = now;
  for (const series of Object.values(points)) {
    const first = series[0];
    if (first) earliest = Math.min(earliest, Date.parse(first.ts));
  }
  const bootedAt = store.bootedAt();

  // One lookup per conversation per response.
  const conversationNames = new Map<string, string | null>();
  const memoizedConversationNameFor: ConversationNameFor = (agentId) => {
    if (!conversationNames.has(agentId)) conversationNames.set(agentId, conversationNameFor(agentId));
    return conversationNames.get(agentId) ?? null;
  };

  const annotations = activityEvents
    .map((event) => resourceAnnotationFromEvent(event, range, now, memoizedConversationNameFor))
    .filter((entry): entry is { tsMs: number; annotation: ResourceHistoryAnnotation } => entry !== null)
    .sort((a, b) => a.tsMs - b.tsMs)
    .map((entry) => entry.annotation);

  return {
    range,
    resolutionMs,
    startedAt: new Date(earliest).toISOString(),
    endsAt: new Date(now).toISOString(),
    bootedAt: bootedAt === null ? null : new Date(bootedAt).toISOString(),
    series: points,
    cpu: points.cpu,
    mem: points.mem,
    cpuPsi: points.cpuPsi,
    annotations,
  };
}

export function getResourceHistoryEffect(
  range: string,
): Effect.Effect<ReturnType<typeof jsonResponse>, never, EventStoreService> {
  return Effect.gen(function* () {
    if (!isHistoryRange(range)) return jsonResponse({ error: RANGE_ERROR }, 400);
    const now = Date.now();
    const eventStore = yield* EventStoreService;
    const events = yield* eventStore.queryByTypeSince('activity.entry', now - RANGE_MS[range], {
      limit: MAX_ANNOTATION_EVENTS,
      payloadEquals: { path: '$.details.category', value: 'resources' },
    });
    return jsonResponse(buildResourceHistoryResponse(range, events, now));
  });
}

export const getResourceHistoryRoute = HttpRouter.add(
  'GET',
  '/api/resources/history/:range',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    return yield* getResourceHistoryEffect(params['range'] ?? '');
  })),
);
