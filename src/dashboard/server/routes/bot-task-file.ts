/**
 * PAN-6363 FR-6: `GET /mcp/bot-file?t=<token>`, the file link a bot gets when it
 * claims a bot task.
 *
 * The link is a capability: the token in the query is the whole authorization,
 * so the route reads no dashboard credential and has no route-scope row (it is
 * outside `/api`). It is a public MCP surface (`PUBLIC_MCP_SURFACES`), so it is
 * reachable over Tailscale Funnel and the relay; the exact-surface rule still
 * holds because the path is fixed and the secret rides in the query.
 *
 * D-9: the service answers a snapshot only for a known token hash of a task
 * that is `claimed` and unexpired, with the snapshot present. A bearer the
 * request carries is resolved only to compare its OAuth client id with the
 * task's bot; it is never required. Every refusal answers the same 404
 * `{ error: 'not_found' }`, so a probe learns nothing.
 *
 * D-19: the body streams from the snapshot with a fixed content type map,
 * `attachment` disposition, `no-store`, `nosniff`, and one optional
 * `Range: bytes=a-b` (or `a-`) answered 206; any other range form is ignored.
 *
 * NFR-1: the URL carries the token, so this route catches its own failures and
 * logs only the error's name. It does not use `httpHandler`, whose error path
 * logs the request URL.
 */
import { open } from 'node:fs/promises';

import { Cause, Effect, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { contentTypeFor } from '../../../lib/bot-tasks/files.js';
import { jsonResponse } from '../http-helpers.js';
import { type BotTaskService, defaultBotTaskService } from '../services/bot-tasks.js';
import { resolveDashboardCredential } from './dashboard-auth.js';
import { getHeaderFromMap, type HeaderMap } from './origin-validation.js';

function notFound(): HttpServerResponse.HttpServerResponse {
  return jsonResponse({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

/** One `bytes=a-b` or `bytes=a-` range inside the file, else null (the whole file). */
export function parseSingleRange(header: string | undefined, size: number): { start: number; end: number } | null {
  const match = header?.trim().match(/^bytes=(\d+)-(\d*)$/);
  if (!match || size === 0) return null;
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null;
  return { start, end };
}

/** A failure of the download route, logged without the URL (which holds the token). */
function failed(cause: Cause.Cause<unknown>): HttpServerResponse.HttpServerResponse {
  if (Cause.hasInterruptsOnly(cause)) return jsonResponse({ error: 'Request cancelled' }, { status: 499 });
  const error = Cause.squash(cause);
  console.error(`[bot-tasks] GET /mcp/bot-file failed: ${error instanceof Error ? error.name : typeof error}`);
  return jsonResponse({ error: 'server_error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
}

export function makeBotTaskFileRouteLayer(service: BotTaskService) {
  return HttpRouter.add(
    'GET',
    '/mcp/bot-file',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // D-19: HEAD is not served, even where a router would map it onto this GET route.
      if (request.method !== 'GET') return notFound();
      const url = HttpServerRequest.toURL(request);
      const token = Option.isSome(url) ? url.value.searchParams.get('t') ?? '' : '';
      const headers = request.headers as HeaderMap;
      const credential = getHeaderFromMap(headers, 'authorization') ? resolveDashboardCredential(headers) : null;
      const bearerClientId = credential?.kind === 'token' ? credential.oauthClientId ?? null : null;
      const download = yield* Effect.promise(() => service.openDownload(token, bearerClientId));
      if (download === null) return notFound();

      const handle = yield* Effect.promise(() => open(download.path, 'r').catch(() => null));
      if (!handle) return notFound();
      const size = (yield* Effect.promise(() => handle.stat())).size;
      const range = parseSingleRange(getHeaderFromMap(headers, 'range'), size);
      const start = range?.start ?? 0;
      const end = range?.end ?? size - 1;
      const responseHeaders: Record<string, string> = {
        'Content-Type': contentTypeFor(download.name),
        'Content-Disposition': `attachment; filename="${download.name}"`,
        'Content-Length': String(size === 0 ? 0 : end - start + 1),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      };
      if (size === 0) {
        yield* Effect.promise(() => handle.close());
        return HttpServerResponse.uint8Array(new Uint8Array(0), { status: 200, headers: responseHeaders });
      }
      // createReadStream closes the handle when the stream ends or is destroyed.
      const body = Stream.fromAsyncIterable<Uint8Array, unknown>(handle.createReadStream({ start, end }), (error) => error);
      return HttpServerResponse.stream(body, { status: range ? 206 : 200, headers: responseHeaders });
    }).pipe(Effect.catchCause((cause) => Effect.sync(() => failed(cause)))),
  );
}

export const botTaskFileRouteLayer = makeBotTaskFileRouteLayer(defaultBotTaskService());
