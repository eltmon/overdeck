/**
 * The list of tools as `tools/list` shows it, and what a tool server and the dashboard tell each other about it
 * (PAN-8349).
 *
 * After an update the dashboard is new, but each running session keeps the `pan mcp serve` of the build it was started
 * with. That process compares its list with the dashboard's through `POST /api/self/mcp-tools`.
 *
 * `ToolListReport` and `ToolListAnswer` outlive a build: a tool server can run for days, so older ones call a newer
 * dashboard. Fields are only added, never renamed and never made required, and both sides ignore fields they do not
 * know. A change to `toolListDigest` makes every running tool server take over the list once, which does no harm.
 */
import { createHash } from 'node:crypto';

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

import { toolHints, type OverdeckTool } from './tool.js';

/** One entry of `tools/list`. */
export type ListedTool = Tool;

export interface ToolListReport {
  /** Random id of this tool server process. */
  session: string;
  /** Its start, in ms. */
  startedAt: number;
  /** Of the list the harness last read. */
  digest: string;
  /** Set when the harness did not read the list `digest` names after it was told; the names are what it lacks. */
  outdated: { digest: string; added: string[]; changed: string[] } | null;
}

export interface ToolListAnswer {
  /** Of the dashboard's list for this caller. */
  digest: string;
  /** That list. Absent when the report shows that the tool server has it already. */
  tools?: ListedTool[];
}

export function listedTool({ name, title, description, inputSchema, scope, openWorld }: OverdeckTool): ListedTool {
  return {
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    annotations: { ...(title ? { title } : {}), ...toolHints(scope), openWorldHint: openWorld === true },
  };
}

/** JSON with the keys of every object sorted, so that only a difference in content counts. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry);
}

/** SHA-256 of what the list shows. The order of the tools does not count. */
export function toolListDigest(tools: readonly ListedTool[]): string {
  return createHash('sha256').update(JSON.stringify(tools.map(sortedJson).sort())).digest('hex');
}

/** The names, sorted, of the tools of `current` that `held` lacks or shows differently. */
export function diffToolLists(held: readonly ListedTool[], current: readonly ListedTool[]): { added: string[]; changed: string[] } {
  const before = new Map(held.map((tool) => [tool.name, sortedJson(tool)]));
  const added = current.filter((tool) => !before.has(tool.name));
  const changed = current.filter((tool) => before.has(tool.name) && before.get(tool.name) !== sortedJson(tool));
  return { added: added.map((tool) => tool.name).sort(), changed: changed.map((tool) => tool.name).sort() };
}
