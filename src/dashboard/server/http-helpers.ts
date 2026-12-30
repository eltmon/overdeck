/**
 * JSON answers for the dashboard routes, as `HttpServerResponse.text` with the JSON content type.
 *
 * This began as a way around a bug of Effect 4.0.0-beta.45, where `HttpServerResponse.json()` made a
 * response without `body._tag`. The bug is gone (4.2.2); the helper stays because the routes use it.
 */
import { HttpServerResponse } from 'effect/http';

export function jsonResponse(
  data: unknown,
  options?: number | { status?: number; headers?: Record<string, string> },
): HttpServerResponse.HttpServerResponse {
  return jsonStringResponse(JSON.stringify(data), options);
}

export function jsonStringResponse(
  json: string,
  options?: number | { status?: number; headers?: Record<string, string> },
): HttpServerResponse.HttpServerResponse {
  const opts = typeof options === 'number' ? { status: options } : options;
  return HttpServerResponse.text(
    json,
    {
      status: opts?.status ?? 200,
      contentType: 'application/json',
      headers: opts?.headers,
    }
  );
}
