/**
 * The Overdeck MCP server (PAN-4649): one tool module that both transports
 * serve — `pan mcp serve` over stdio and `POST /mcp` on the dashboard in
 * stateless JSON mode.
 *
 * Every tool proxies to an existing dashboard HTTP route with the caller's
 * Bearer `odk_` token (`dashboard-api.ts`), so the route-scope table judges
 * each call and no operation gains a second path (parent PRD D-21). The tool
 * layer adds one check of its own: `answer_question` needs `approve`
 * (D-4649-5). `tools/list` and `tools/call` only ever see a caller's visible
 * tools (scope and audience, PAN-4927 D-14; and, for an isolated caller,
 * `fencedForIsolated`, PAN-6304 — a tool every one of whose routes
 * `isolatedAgentFence` always refuses for an isolated token); a hidden tool
 * answers like an unknown one. It uses the low-level SDK `Server` with
 * hand-written JSON Schemas (D-4649-12).
 *
 * `tools/list` also carries each tool's `title` (top-level and in
 * `annotations.title`) and the `readOnlyHint`/`destructiveHint` annotations
 * derived from its scope (`listedTool` in `tool-list.ts`, PAN-6237 D-1): `read:` scopes are
 * read-only, every other scope may modify or delete data. Catalogs such as
 * Claude's directory require both. Every tool also carries an explicit
 * `openWorldHint`: `true` for the `browser_*` tools, which reach arbitrary web
 * pages, `false` for the rest (PAN-6244).
 *
 * A labelled server also records `mcp_tool_called` through
 * `../telemetry/mcp.js` (PAN-5083); an unlabelled one records nothing.
 *
 * The server of a running session also follows the dashboard's list after an
 * update (`tool-follow.ts`, PAN-8349); without a follower the list is fixed.
 *
 * This module imports only Node built-ins, the SDK, `../access-tokens.js`,
 * `../telemetry/mcp.js` and its own files; it never imports dashboard server
 * code.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { scopeSatisfies } from '../access-tokens.js';
import { mcpUsageTelemetry, type McpUsageLabel, type McpUsageTelemetry } from '../telemetry/mcp.js';
import { errorResult, type McpToolContext, type OverdeckTool } from './tool.js';
import type { ToolFollower } from './tool-follow.js';
import { listedTool } from './tool-list.js';
import { APPROVE_TOOLS } from './tools-approve.js';
import { BROWSER_TOOLS } from './tools-browser.js';
import { BROWSER_OBSERVE_TOOLS } from './tools-browser-observe.js';
import { BROWSER_EXTENSION_TOOLS } from './tools-browser-extensions.js';
import { AGENT_LIST_TOOLS } from './tools-agents.js';
import { OWN_RULE_TOOLS } from './tools-bot-rules.js';
import { BOT_TASK_TOOLS } from './tools-bot-tasks.js';
import { CHAT_TOOLS } from './tools-chat.js';
import { DELEGATE_TOOLS } from './tools-delegate.js';
import { LANE_TOOLS } from './tools-lanes.js';
import { ORDER_TOOLS } from './tools-orders.js';
import { PR_LINK_TOOLS, PR_WAIT_TOOLS, PR_WATCH_TOOLS } from './tools-pr.js';
import { PLAYBOOK_TOOLS } from './tools-playbooks.js';
import { READ_TOOLS } from './tools-read.js';
import { SCHEDULE_TOOLS } from './tools-schedule.js';
import { SELF_TOOLS } from './tools-self.js';
import { SIGN_IN_TOOLS } from './tools-sign-in.js';
import { SKILL_PACK_TOOLS } from './tools-skill-packs.js';
import { WRITE_TOOLS } from './tools-write.js';

export type { McpToolContext, OverdeckTool } from './tool.js';
export { hasAgentId, routeErrorResult } from './tool.js';

export const MCP_SERVER_NAME = 'overdeck';
/** The server reports a fixed version; `list_machines` carries the real `serverVersion`. */
const MCP_SERVER_VERSION = '0.0.0';

/** The default scopes Copy MCP URL and the docs name (D-4649-3). */
export const MCP_DEFAULT_SCOPES = ['read:state', 'read:conversations', 'operate'] as const;

/** Every tool, in tools/list order. Exported so tests compare against it. */
export const ALL_TOOLS: readonly OverdeckTool[] = [...READ_TOOLS, ...WRITE_TOOLS, ...BOT_TASK_TOOLS, ...OWN_RULE_TOOLS, ...SCHEDULE_TOOLS, ...PR_LINK_TOOLS, ...APPROVE_TOOLS, ...SELF_TOOLS, ...PR_WATCH_TOOLS, ...PR_WAIT_TOOLS, ...CHAT_TOOLS, ...DELEGATE_TOOLS, ...LANE_TOOLS, ...ORDER_TOOLS, ...SKILL_PACK_TOOLS, ...BROWSER_TOOLS, ...BROWSER_OBSERVE_TOOLS, ...BROWSER_EXTENSION_TOOLS, ...SIGN_IN_TOOLS, ...AGENT_LIST_TOOLS, ...PLAYBOOK_TOOLS];

/**
 * The tools a caller may list and call: its scopes cover the tool's scope, agent-only tools need
 * an agent token (PAN-4927 D-14), bot-only tools need a bot caller (PAN-6363 D-11), and a tool
 * marked `fencedForIsolated` is dropped for an isolated caller (PAN-6304) because every route it
 * calls always answers 403 for one. The session of a managed bot gets its own tools and no other (PAN-8189).
 */
export function visibleTools(ctx: Pick<McpToolContext, 'scopes' | 'isAgent' | 'isolated' | 'isBot' | 'isManagedBot'>, tools: readonly OverdeckTool[] = ALL_TOOLS): OverdeckTool[] {
  return tools.filter((tool) => {
    const audienceOk = ctx.isManagedBot || tool.audience === 'managed-bot'
      ? ctx.isManagedBot === true && tool.audience === 'managed-bot'
      : tool.audience === 'any' || (tool.audience === 'agent' ? ctx.isAgent : ctx.isBot === true);
    return scopeSatisfies(ctx.scopes, tool.scope) && audienceOk && !(tool.fencedForIsolated && ctx.isolated);
  });
}

export function createOverdeckMcpServer(
  ctx: McpToolContext,
  tools: readonly OverdeckTool[] = ALL_TOOLS,
  usage?: { label: McpUsageLabel; telemetry?: McpUsageTelemetry },
  follower?: ToolFollower,
): Server {
  const server = new Server({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, { capabilities: { tools: follower ? { listChanged: true } : {} } });
  const visible = visibleTools(ctx, tools);
  const byName = new Map(visible.map((tool) => [tool.name, tool]));
  const listed = visible.map(listedTool);
  if (follower) {
    follower.attach(listed, () => server.sendToolListChanged());
    server.onclose = () => follower.close();
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: follower ? follower.read() : listed }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const runner = follower ? follower.runnerOf(request.params.name) : 'here';
    // Not counted here: `/mcp` counts a relayed call.
    if (follower && runner === 'dashboard') return follower.relay(request.params.name, request.params.arguments ?? {});
    const tool = runner === 'here' ? byName.get(request.params.name) : undefined;
    if (!tool) return errorResult(`Unknown tool ${request.params.name}`);
    if (usage) (usage.telemetry ?? mcpUsageTelemetry).noteToolCall(usage.label, tool.name, request.params);
    try {
      return await tool.run(request.params.arguments ?? {}, ctx);
    } catch (error: unknown) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
  });

  return server;
}
