/**
 * PAN-2997: tells the dashboard when the Linear MCP server wants a sign-in, and when it works again.
 * A call that fails comes as PostToolUseFailure with an `error` and no `tool_response`.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentDir, isObject, type HookContext } from './context.js';

type Event = Record<string, unknown>;

/** Neither MIN-401 nor "AUR-4015" is an error: the number needs its own word. */
const AUTH_ERROR = /requires authentication|not authenticated|unauthorized|(^|[^0-9A-Za-z-])401([^0-9]|$)/im;
/** Linear's hosted server, and the address before it. A backslash ends it: in an answer that is JSON, a line break follows as `\n`. */
const AUTH_URL = /https:\/\/(?:mcp\.linear\.app\/authorize|linear\.app\/oauth\/authorize)[^"\s<>\\]*/;

function asText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

/** The events of one finished Linear call, for `emitEvents`. The mark on the disk says that a sign-in is open. */
export function linearAuthEvents(ctx: HookContext, agentId: string): Event[] {
  const { payload } = ctx;
  const tool = payload.tool_name;
  if (typeof tool !== 'string' || !tool.startsWith('mcp__linear__')) return [];
  const dir = agentDir(ctx, agentId);
  const mark = join(dir, 'linear-mcp-auth-pending');

  const required = (authUrl: string | null): Event => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(mark, '');
    } catch {
      // Then nothing clears the banner by itself.
    }
    return { kind: 'linear_mcp_auth_required', authUrl };
  };

  if (ctx.event === 'PostToolUseFailure') {
    const fired = { kind: 'hook_fired', hookName: 'PostToolUseFailure', tool };
    return AUTH_ERROR.test(asText(payload.error)) ? [fired, required(null)] : [fired];
  }

  const response = payload.tool_response ?? payload.tool_result;
  if (tool === 'mcp__linear__authenticate') return [required(AUTH_URL.exec(asText(response))?.[0] ?? null)];
  // Only an answer that calls itself an error is searched: the title of an issue can hold "unauthorized".
  const isError = isObject(response) && (response.isError === true || (response.error ?? null) !== null);
  if (isError && AUTH_ERROR.test(asText(response))) return [required(null)];
  if (!existsSync(mark)) return [];
  rmSync(mark, { force: true });
  return [{ kind: 'linear_mcp_auth_healthy' }];
}
