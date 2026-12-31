/**
 * Claude Code launch flags for the `overdeck` MCP server (PAN-4927 W-INJ1, PAN-4932 C-1).
 * Leaf module so launcher-generator.ts imports it without an import cycle.
 * Equals form on purpose: `--allowedTools <x> "$prompt"` swallows the prompt.
 */
import { shellQuote } from '../shell-quote.js';

export const OVERDECK_MCP_SERVER_NAME = 'overdeck';
/** PAN-8189: set to `1` for the `pan mcp serve` of a managed bot's session, which then lists the tools of a bot. */
export const OVERDECK_MANAGED_BOT = 'OVERDECK_MANAGED_BOT';
export const CLAUDE_OVERDECK_MCP_CONFIG_FILE = 'overdeck-mcp.json';
const ALLOWED_TOOLS_FLAG = /(^|\s)--allowed(Tools|-tools)(=|\s)/;

/**
 * ` --mcp-config=<path>` plus ` --allowedTools=mcp__<name>,...` (default `mcp__overdeck`) when `command` has no
 * allow-list yet, and ` --strict-mcp-config` when `strict` (PAN-5061); '' without a path or strict. No `opts` keeps the pre-PAN-5061 output.
 * PAN-4591: when `command` already has a role allow-list, `forceAllow` names (e.g. `semgrep`) still get their
 * own `--allowedTools=mcp__<name>,...` appended, so a resumed review lane's role allow-list keeps Overdeck-managed
 * servers callable; otherwise output is unchanged (the names above already cover them).
 */
export function overdeckMcpArgs(
  configPath: string | undefined,
  command: string,
  opts: { serverNames?: readonly string[]; strict?: boolean; forceAllow?: readonly string[] } = {},
): string {
  const strict = opts.strict ? ' --strict-mcp-config' : '';
  if (!configPath) return strict;
  const names = opts.serverNames && opts.serverNames.length > 0 ? opts.serverNames : [OVERDECK_MCP_SERVER_NAME];
  const hasAllowList = ALLOWED_TOOLS_FLAG.test(command);
  const forceAllow = opts.forceAllow && opts.forceAllow.length > 0 ? opts.forceAllow : [];
  const allow = hasAllowList
    ? (forceAllow.length > 0 ? ` --allowedTools=${forceAllow.map((n) => `mcp__${n}`).join(',')}` : '')
    : ` --allowedTools=${names.map((n) => `mcp__${n}`).join(',')}`;
  return ` --mcp-config=${shellQuote(configPath)}${allow}${strict}`;
}
