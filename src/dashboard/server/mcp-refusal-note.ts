/**
 * PAN-6291 D-5: the `/mcp` route tells the public MCP funnel middleware why the transport refused a
 * request, so the funnel entry can name the reason without reading the body (funnel D-8). Keyed by
 * the request's `source`, which `request.modify()` keeps, so the gate's modified request and the
 * middleware's request share one entry. A leaf module: routes/mcp.ts and public-mcp-funnel.ts both
 * import it.
 */
import type { HttpServerRequest } from 'effect/unstable/http';

export interface McpRefusalNote {
  /** A fixed reason code from `refusalReason` (src/lib/mcp/mcp-refusal.ts). */
  reason: string;
  /** True for an expected version probe (PAN-6291 FR-2). */
  expectedProbe: boolean;
}

const notes = new WeakMap<object, McpRefusalNote>();

function keyOf(request: HttpServerRequest.HttpServerRequest): object | null {
  const source = (request as { source?: unknown }).source;
  return typeof source === 'object' && source !== null ? source : null;
}

export function noteMcpRefusal(request: HttpServerRequest.HttpServerRequest, note: McpRefusalNote): void {
  const key = keyOf(request);
  if (key !== null) notes.set(key, note);
}

export function mcpRefusalNoteOf(request: HttpServerRequest.HttpServerRequest): McpRefusalNote | null {
  const key = keyOf(request);
  return key === null ? null : notes.get(key) ?? null;
}
