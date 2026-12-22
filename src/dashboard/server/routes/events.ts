/**
 * External Event Stream route — public SSE feed for third-party integrations.
 *
 *   GET /events/stream  — SSE stream of DomainEvents with filtering + resume
 *   GET /events/version — capability discovery: { version, catalog }
 *
 * Contract: docs/EXTERNAL-EVENT-STREAM.md
 *
 * Design:
 *   - One-way SSE (server → client); consumers use the EventSource API.
 *   - Resumable via Last-Event-ID header or ?since= query param.
 *   - Filterable via ?types=, ?sources=, ?issueId= query params.
 *   - The server binds 0.0.0.0; the remote request gate requires a credential
 *     from non-local callers.
 *   - Bearer auth: a `read:events` access token (PAN-2351), or the
 *     OVERDECK_EVENTS_TOKEN env var when it is set.
 *
 * Stability: only the event types in PUBLIC_CATALOG are part of the public
 * contract. Internal events are not exposed on this route.
 *
 * PAN-630: `projectEventStream` builds a teammate's project-filtered stream
 * from the same byte stream (served by `routes/team-member.ts`).
 */

import { Effect, Layer, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { getEventStore, type EventStore, type StoredEvent } from '../event-store.js';
import { retainAllAgentOutputInterest } from '../services/agent-output-service.js';
import { jsonResponse } from '../http-helpers.js';
import { endStreamOnDeviceRevocation } from '../device-connections.js';
import { scopeSatisfies } from '../../../lib/access-tokens.js';
import { isolatedCallerOf } from '../isolated-agent-fence.js';
import { credentialScopes, type DashboardCredential, isFromIsolatedPeer, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const PUBLIC_CATALOG = [
  'activity.entry',
  'activity.detailed',
  'activity.tts',
  'activity.updated',
  'agent.started',
  'agent.stopped',
  'agent.heartbeat_dead',
  'agent.output_received',
  'workspace.created',
  'workspace.destroyed',
  'issue.status_changed',
  'dashboard.lifecycle_started',
  'dashboard.lifecycle_completed',
  'dashboard.lifecycle_failed',
] as const;

const EVENT_STREAM_VERSION = 1;
const KEEPALIVE_INTERVAL_MS = 15_000;
// Cap replay on a single connection. With 7-day retention the event table can
// easily hold hundreds of thousands of rows, and `store.readFrom(0)` materializes
// all of them into a JS array at once — which blew the heap on the first smoke
// test. Sidecars that reconnect after a short gap will never hit this cap;
// consumers that need bulk historical export should use a dedicated pagination
// API (future work), not live SSE replay.
const MAX_REPLAY_EVENTS = 1000;

interface StreamFilters {
  types: Set<string> | null;
  sources: Set<string> | null;
  issueId: string | null;
}

function parseCsv(value: string | null): Set<string> | null {
  if (!value) return null;
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? new Set(parts) : null;
}

function matchesFilter(event: StoredEvent, filters: StreamFilters): boolean {
  if (!isPublicEventType(event.type)) return false;
  if (filters.types && !filters.types.has(event.type)) return false;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (filters.sources) {
    const source = payload['source'];
    if (typeof source !== 'string' || !filters.sources.has(source)) return false;
  }
  if (filters.issueId) {
    if (payload['issueId'] !== filters.issueId) return false;
  }
  return true;
}

function isPublicEventType(type: string): boolean {
  return (PUBLIC_CATALOG as readonly string[]).includes(type);
}

export function formatFrame(event: StoredEvent): string {
  const data = JSON.stringify({
    type: event.type,
    sequence: event.sequence,
    timestamp: event.timestamp,
    payload: event.payload,
  });
  // In-memory-only events (emitOnly) carry sequence -1. Omit the SSE id: line
  // for those frames so they do not advance the client's Last-Event-ID cursor;
  // persisted rows use AUTOINCREMENT >= 1, so real-event replay is unaffected.
  const idLine = event.sequence >= 0 ? `id: ${event.sequence}\n` : '';
  return `event: ${event.type}\n${idLine}data: ${data}\n\n`;
}

function getHeader(
  request: HttpServerRequest.HttpServerRequest,
  name: string,
): string | undefined {
  const value = (request.headers as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function authorized(request: HttpServerRequest.HttpServerRequest): boolean {
  const credential = resolveRequestCredential(request);
  // PAN-7023: who the caller is comes before the shared token; the stream is fenced for an isolated agent.
  if (isolatedCallerOf(credential) !== null || isFromIsolatedPeer(request)) return false;
  const expected = process.env['OVERDECK_EVENTS_TOKEN'];
  if (!expected) return true;
  // PAN-2351: a dashboard credential with read:events works alongside the env token.
  if (credential && scopeSatisfies(credentialScopes(credential), 'read:events')) return true;
  const header = getHeader(request, 'authorization');
  if (!header) return false;
  const [scheme, token] = header.split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' && token === expected;
}

/** The store calls an SSE stream needs. */
type SseEventSource = Pick<EventStore, 'subscribe' | 'readFrom' | 'getLatestSequence'>;

/**
 * The SSE byte stream both stream routes share: replay from `since` (capped at
 * MAX_REPLAY_EVENTS), a `: connected` comment, then every live event `accept`
 * keeps, with a keepalive comment every 15 s. Cancelling the stream unsubscribes.
 */
function sseByteStream(store: SseEventSource, accept: (event: StoredEvent) => boolean, since: number, retainOutput: boolean): Stream.Stream<Uint8Array, unknown> {
  const encoder = new TextEncoder();

  // Closure-scoped cleanup shared between start() and cancel().
  let cleanup: (() => void) | null = null;

  const nodeStream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let cleanedUp = false;
      const safeEnqueue = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          closed = true;
        }
      };

      // Replay missed events before subscribing live — preserves ordering.
      // We MUST cap BEFORE calling readFrom(): the store's readFrom() uses
      // `stmt.all()` which materializes every matching row into memory at
      // once. `since=0` against 7 days of history OOMs the dashboard.
      //
      // We use the latest sequence to compute a safe effective `since` that
      // bounds the result set to ~MAX_REPLAY_EVENTS rows. Sequences are
      // monotonic AUTOINCREMENT, so (latest - since) is an upper bound on
      // the number of rows that would be returned (compaction only makes it
      // smaller, which is still safe).
      if (Number.isFinite(since) && since >= 0) {
        try {
          const latestSeq = store.getLatestSequence();
          let effectiveSince = since;
          const span = latestSeq - since;
          if (span > MAX_REPLAY_EVENTS) {
            const skipped = span - MAX_REPLAY_EVENTS;
            effectiveSince = since + skipped;
            safeEnqueue(
              encoder.encode(
                `: replay truncated, skipped ${skipped} events (cap ${MAX_REPLAY_EVENTS})\n\n`,
              ),
            );
          }
          const missed = store.readFrom(effectiveSince);
          for (const event of missed) {
            if (accept(event)) {
              safeEnqueue(encoder.encode(formatFrame(event)));
            }
          }
        } catch (err) {
          console.error('[events/stream] replay failed:', err);
        }
      }

      // Initial keepalive so clients see the stream as open even with no events.
      safeEnqueue(encoder.encode(`: connected\n\n`));

      const unsubscribe = store.subscribe((event) => {
        if (!accept(event)) return;
        safeEnqueue(encoder.encode(formatFrame(event)));
      });
      const releaseOutputInterest = retainOutput ? retainAllAgentOutputInterest() : () => undefined;

      const keepalive = setInterval(() => {
        safeEnqueue(encoder.encode(`: keepalive\n\n`));
      }, KEEPALIVE_INTERVAL_MS);

      cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        releaseOutputInterest();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
    },
    cancel() {
      if (cleanup) {
        cleanup();
        cleanup = null;
      }
    },
  });

  return Stream.fromReadableStream<Uint8Array, unknown>({
    evaluate: () => nodeStream,
    onError: (err) => err,
  });
}

function sseResponse(stream: Stream.Stream<Uint8Array, unknown>): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.stream(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // Defeat reverse-proxy response buffering (nginx, Cloudflare, etc.)
      'X-Accel-Buffering': 'no',
    },
  });
}

/**
 * The event types a teammate's project stream carries (PAN-630): the public
 * catalog plus `agent.status_changed`, which the shared Work view needs to show
 * an agent starting and stopping.
 */
const MEMBER_STREAM_EXTRA_TYPES: ReadonlySet<string> = new Set(['agent.status_changed']);

/** True when a teammate's stream of `projectKey` carries `event`: a public (or member) type whose `payload.issueId` maps to the project. */
export function memberStreamAccepts(event: StoredEvent, projectKey: string, issueProject: (issueId: string) => string | null): boolean {
  if (!isPublicEventType(event.type) && !MEMBER_STREAM_EXTRA_TYPES.has(event.type)) return false;
  const issueId = ((event.payload ?? {}) as Record<string, unknown>)['issueId'];
  return typeof issueId === 'string' && issueId !== '' && issueProject(issueId) === projectKey;
}

/**
 * A teammate's live event stream of one project (PAN-630 D-5): only events whose
 * `payload.issueId` maps to `projectKey`; an event without one is dropped. It ends
 * when the member credential is revoked or its connections are closed
 * (`endStreamOnDeviceRevocation`). The caller authorizes before building it.
 */
export function projectEventStream(opts: {
  projectKey: string;
  credential: DashboardCredential | null;
  issueProject: (issueId: string) => string | null;
  since?: number;
  store?: SseEventSource;
}): Stream.Stream<Uint8Array, unknown> {
  return endStreamOnDeviceRevocation(
    sseByteStream(opts.store ?? getEventStore(), (event) => memberStreamAccepts(event, opts.projectKey, opts.issueProject), opts.since ?? NaN, true),
    opts.credential,
  );
}

/** `projectEventStream` as the SSE response. */
export function projectEventStreamResponse(opts: Parameters<typeof projectEventStream>[0]): HttpServerResponse.HttpServerResponse {
  return sseResponse(projectEventStream(opts));
}

// ─── Route: GET /events/stream ────────────────────────────────────────────────

const getEventStreamRoute = HttpRouter.add(
  'GET',
  '/events/stream',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (!authorized(request)) {
        return jsonResponse({ error: 'unauthorized' }, { status: 401 });
      }

      const urlOpt = HttpServerRequest.toURL(request);
      const sp = Option.isSome(urlOpt)
        ? urlOpt.value.searchParams
        : new URLSearchParams();

      const filters: StreamFilters = {
        types: parseCsv(sp.get('types')),
        sources: parseCsv(sp.get('sources')),
        issueId: sp.get('issueId'),
      };

      // Resume semantics: Last-Event-ID header wins over ?since= (standard SSE behavior).
      const lastEventIdHeader = getHeader(request, 'last-event-id');
      const fromLastEventId =
        lastEventIdHeader && lastEventIdHeader.length > 0
          ? parseInt(lastEventIdHeader, 10)
          : NaN;
      const sinceParam = sp.get('since');
      const since = Number.isFinite(fromLastEventId)
        ? fromLastEventId
        : sinceParam
          ? parseInt(sinceParam, 10)
          : NaN;

      return sseResponse(endStreamOnDeviceRevocation(
        sseByteStream(getEventStore(), (event) => matchesFilter(event, filters), since, !filters.types || filters.types.has('agent.output_received')),
        resolveRequestCredential(request),
      ));
    }),
  ),
);

// ─── Route: GET /events/version ───────────────────────────────────────────────

const getEventVersionRoute = HttpRouter.add(
  'GET',
  '/events/version',
  jsonResponse({
    version: EVENT_STREAM_VERSION,
    catalog: PUBLIC_CATALOG,
  }),
);

// ─── Layer ────────────────────────────────────────────────────────────────────

export const eventsRouteLayer = Layer.mergeAll(
  getEventStreamRoute,
  getEventVersionRoute,
);

export default eventsRouteLayer;
