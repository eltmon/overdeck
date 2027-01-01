/**
 * The shape every Overdeck MCP tool shares (PAN-4649), plus the result and
 * argument helpers the tool files use. Kept apart from `server.ts` so the tool
 * files and the server do not import each other. Also carries the visibility
 * fields (PAN-4927 W-MCP1): a tool's `scope` and `audience`, and the caller's
 * `isAgent` flag. PAN-6304 adds `fencedForIsolated` and the caller's `isolated`
 * flag: a tool marked this way calls only routes `isolatedAgentFence` always
 * refuses for an isolated token, so `tools/list` drops it instead of offering
 * a tool that can only ever answer 403. PAN-6363 adds the `bot` audience and
 * the caller's `isBot` flag: the bot task inbox tools are listed only to a bot.
 * PAN-8189 adds the `managed-bot` audience: the session of a managed bot lists only these tools, and nobody else lists them.
 */
import { LATE_PERMISSION_ANSWER_CODE } from '@overdeck/contracts';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

import type { AccessTokenScope } from '../access-tokens.js';
import type { DashboardApi, DashboardApiResponse } from './dashboard-api.js';

export interface McpToolContext {
  api: DashboardApi;
  /** The scopes of the token the caller presented. */
  scopes: readonly string[];
  /** True when the token belongs to a managed agent (`hasAgentId`, PAN-4927 D-14). */
  isAgent: boolean;
  /** PAN-6304: true when the caller is an isolated agent token and isolation is on. */
  isolated?: boolean;
  /** PAN-6363 D-11: true when the token belongs to a connected bot (it carries an OAuth client id). */
  isBot?: boolean;
  /** PAN-8189: true for the session of a managed bot. The routes decide what it may do; this only keeps its list short. */
  isManagedBot?: boolean;
}

export interface OverdeckTool {
  name: string;
  /** Display name for catalogs and clients (PAN-6237 D-2); emitted as Tool.title and annotations.title. */
  title: string;
  description: string;
  inputSchema: Tool['inputSchema'];
  /** The scope of the route this tool calls; tools/list hides the tool from tokens without it (PAN-4927 D-14). */
  scope: AccessTokenScope;
  /** `'agent'`: listed only to agent tokens. `'bot'`: listed only to a connected bot (PAN-6363 D-11). `'managed-bot'`: PAN-8189. */
  audience: 'any' | 'agent' | 'bot' | 'managed-bot';
  /** PAN-6244 D-C1: true when the tool reaches arbitrary web pages (the `browser_*` tools); tools/list emits it as annotations.openWorldHint. */
  openWorld?: true;
  /** PAN-6304: true when every route this tool calls is always refused for an isolated agent token; `tools/list` drops it for an isolated caller. */
  fencedForIsolated?: true;
  run(args: Record<string, unknown>, ctx: McpToolContext): Promise<CallToolResult>;
}

/** PAN-6237 D-1: read scopes are read-only; every other scope may modify or delete data. */
export function toolHints(scope: AccessTokenScope): { readOnlyHint: boolean; destructiveHint: boolean } {
  const readOnly = scope.startsWith('read:');
  return { readOnlyHint: readOnly, destructiveHint: !readOnly };
}

/** PAN-4927 D-12: no wait route or wait tool blocks longer than this. */
export const WAIT_CHUNK_MS = 50_000;

/**
 * True when a token record or credential names a managed agent (PAN-4927 D-6,
 * D-14): `agentId` is a non-empty string. Reads the field structurally, so it
 * compiles before and after W-TOK1 adds `agentId` to the record and credential types.
 */
export function hasAgentId(value: object): boolean {
  return 'agentId' in value && typeof value.agentId === 'string' && value.agentId.length > 0;
}

/** A successful tool result: the data as pretty-printed JSON text. */
export function jsonResult(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** A successful result with an image (PAN-6042 D-20): the JSON text first, then the image. */
export function imageResult(json: unknown, image: { readonly data: string; readonly mimeType: string }): CallToolResult {
  return {
    content: [
      { type: 'text', text: JSON.stringify(json, null, 2) },
      { type: 'image', data: image.data, mimeType: image.mimeType },
    ],
  };
}

/** A tool error with operator-readable text. */
export function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

/** True for a 2xx route answer. */
export function isOk(response: DashboardApiResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

/** Map a non-2xx route answer to an MCP tool error: `HTTP <status>: <error>` plus `missingScope` when present. */
export function routeErrorResult(response: DashboardApiResponse): CallToolResult {
  const body = response.json && typeof response.json === 'object' ? (response.json as Record<string, unknown>) : {};
  const error = typeof body['error'] === 'string' ? body['error'] : 'request failed';
  const missingScope = typeof body['missingScope'] === 'string' ? ` (missingScope: ${body['missingScope']})` : '';
  // PAN-7057: the confirmation of a late approval repeats the refusal's `since`.
  const confirm = body['code'] === LATE_PERMISSION_ANSWER_CODE ? ` To allow it anyway, call again with confirmedSince: "${String(body['since'])}".` : '';
  return errorResult(`HTTP ${response.status}: ${error}${missingScope}${confirm}`);
}

/** The route's JSON on 2xx, else the route error. */
export function routeResult(response: DashboardApiResponse, project: (json: unknown) => unknown = (json) => json): CallToolResult {
  return isOk(response) ? jsonResult(project(response.json)) : routeErrorResult(response);
}

export type ArgResult<T> = { ok: true; value: T } | { ok: false; error: CallToolResult };

/** A required non-empty string argument. */
export function requiredString(args: Record<string, unknown>, field: string): ArgResult<string> {
  const value = args[field];
  if (typeof value !== 'string' || !value.trim()) return { ok: false, error: errorResult(`${field} is required and must be a non-empty string`) };
  return { ok: true, value };
}

/** An optional string argument; `undefined` when absent. */
export function optionalString(args: Record<string, unknown>, field: string): ArgResult<string | undefined> {
  const value = args[field];
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, error: errorResult(`${field} must be a string`) };
  return { ok: true, value };
}

/** An optional integer argument within `[min, max]`; `fallback` when absent. */
export function optionalInteger<F extends number | undefined>(
  args: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  fallback: F,
): ArgResult<number | F> {
  const value = args[field];
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: errorResult(`${field} must be an integer from ${min} to ${max}`) };
  }
  return { ok: true, value };
}
