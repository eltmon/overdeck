/**
 * `POST /api/self/mcp-tools` (PAN-8349): the tool server of a running session says which list of Overdeck tools its
 * harness holds, and gets this dashboard's list when it has another one. The body is a `ToolListReport`, the answer a
 * `ToolListAnswer` (`src/lib/mcp/tool-list.ts`, which says how the format may change).
 *
 * Auth: the route-scope table asks for `read:state`, and the handler for an agent token. The list is the one that
 * `tools/list` of `POST /mcp` shows to the same token. Reports are kept for conversations only.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { visibleTools } from '../../../lib/mcp/server.js';
import type { OverdeckTool } from '../../../lib/mcp/tool.js';
import { listedTool, toolListDigest, type ToolListAnswer, type ToolListReport } from '../../../lib/mcp/tool-list.js';
import { recordToolReport } from '../../../lib/overdeck/mcp-tool-reports.js';
import { jsonResponse } from '../http-helpers.js';
import { NOT_AN_AGENT_TOKEN, type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import { type DashboardCredential, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { mcpCallerOf } from './mcp.js';
import type { SelfRouteResult } from './self-jobs.js';

export interface SelfMcpToolsRouteDeps {
  caller?: SelfCallerDeps;
  /** Every tool of this build. */
  tools?: readonly OverdeckTool[];
}

const BAD_BODY = { error: 'body must be { session, startedAt, digest, outdated }', code: 'bad-body' } as const;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === 'string');

function reportOf(text: string): ToolListReport | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { session, startedAt, digest, outdated } = body as Record<string, unknown>;
  if (!isText(session) || typeof startedAt !== 'number' || !isText(digest)) return null;
  if (outdated === null || outdated === undefined) return { session, startedAt, digest, outdated: null };
  if (typeof outdated !== 'object') return null;
  const { digest: missed, added, changed } = outdated as Record<string, unknown>;
  if (!isText(missed) || !isNames(added) || !isNames(changed)) return null;
  return { session, startedAt, digest, outdated: { digest: missed, added, changed } };
}

export function handleMcpTools(credential: DashboardCredential | null, bodyText: string, deps: SelfMcpToolsRouteDeps = {}): SelfRouteResult {
  if (credential?.kind !== 'token') return { status: 403, body: NOT_AN_AGENT_TOKEN };
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const report = reportOf(bodyText);
  if (report === null) return { status: 400, body: BAD_BODY };
  const tools = visibleTools(mcpCallerOf(credential), deps.tools).map(listedTool);
  const digest = toolListDigest(tools);
  const { tmuxSession } = resolved.caller;
  if (tmuxSession !== null) recordToolReport(tmuxSession, report, { digest, names: tools.map((tool) => tool.name) });
  const known = report.digest === digest || report.outdated?.digest === digest;
  const answer: ToolListAnswer = known ? { digest } : { digest, tools };
  return { status: 200, body: answer };
}

export function makeSelfMcpToolsRouteLayer(deps: SelfMcpToolsRouteDeps = {}) {
  return HttpRouter.add(
    'POST',
    '/api/self/mcp-tools',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const result = handleMcpTools(resolveRequestCredential(request), bodyText, deps);
      return jsonResponse(result.body, { status: result.status });
    })),
  );
}

export const selfMcpToolsRouteLayer = makeSelfMcpToolsRouteLayer();
