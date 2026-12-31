/**
 * Lets a running `pan mcp serve` follow the tool list of the dashboard (PAN-8349).
 *
 * The process holds the tools of the build it was started from, and it can run for days. After an update the dashboard
 * is new and this process is not. So it asks once a minute whether its list is still current
 * (`POST /api/self/mcp-tools`). If not, it takes over the dashboard's list, tells the harness
 * (`notifications/tools/list_changed`), and relays the calls of tools it has no current code for to `POST /mcp`.
 *
 * Whether the harness reads the list again decides, not its name: it gets 10 s after the signal. If it did not read by
 * then, the next report says which tools it lacks, and the conversation shows that it needs a restart. A harness that
 * reads later clears that by itself.
 *
 * A dashboard that does not answer, or answers with an error, is no news: the next check asks again. Nothing here writes
 * to stdout, which carries only JSON-RPC.
 */
import { randomUUID } from 'node:crypto';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DashboardApi } from './dashboard-api.js';
import { errorResult, isOk } from './tool.js';
import { diffToolLists, toolListDigest, type ListedTool, type ToolListAnswer, type ToolListReport } from './tool-list.js';

const CHECK_MS = 60_000;
const REREAD_MS = 10_000;
/** `/mcp` answers 406 to anything less. */
const MCP_ACCEPT = 'application/json, text/event-stream';

export interface ToolFollowTimings {
  /** Between two checks. */
  checkMs?: number;
  /** How long the harness has to read the list again after the signal. */
  rereadMs?: number;
}

export interface ToolFollower {
  /** Called once by the server: its own tools as `tools/list` shows them, and how to send the signal. */
  attach(builtIn: readonly ListedTool[], signal: () => Promise<void>): void;
  /** The answer to a `tools/list` of the harness. */
  read(): ListedTool[];
  /** Who runs a call: this process, the dashboard, or nobody because the tool is unknown. */
  runnerOf(name: string): 'here' | 'dashboard' | null;
  relay(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): void;
}

interface ToolList {
  digest: string;
  tools: readonly ListedTool[];
}

const hasTool = (list: ToolList, name: string): boolean => list.tools.some((tool) => tool.name === name);

export function createToolFollower({ api, checkMs = CHECK_MS, rereadMs = REREAD_MS }: { api: DashboardApi } & ToolFollowTimings): ToolFollower {
  const session = randomUUID();
  const startedAt = Date.now();
  const closing = new AbortController();
  let builtIn: readonly ListedTool[] = [];
  let sendSignal: () => Promise<void> = async () => undefined;
  /** The dashboard's list as far as this process knows. */
  let current: ToolList = { digest: '', tools: [] };
  /** The list the harness last read. */
  let held: ToolList | null = null;
  /** The tools whose definition the harness holds is the one of this build. */
  let runsHere = new Set<string>();
  let outdated: ToolListReport['outdated'] = null;
  let checkTimer: NodeJS.Timeout | undefined;
  let rereadTimer: NodeJS.Timeout | undefined;
  let checking = false;
  let checkAgain = false;

  function settle(): void {
    clearTimeout(rereadTimer);
    outdated = null;
  }

  function takeOver(list: ToolList): void {
    settle();
    current = list;
    rereadTimer = setTimeout(() => {
      outdated = { digest: current.digest, ...diffToolLists(held?.tools ?? [], current.tools) };
      void check();
    }, rereadMs);
    rereadTimer.unref();
    void sendSignal().catch(() => undefined);
  }

  async function ask(): Promise<void> {
    if (!held) return;
    const report: ToolListReport = { session, startedAt, digest: held.digest, outdated };
    const response = await api.request('POST', '/api/self/mcp-tools', report, { signal: closing.signal });
    const answer = response.json as Partial<ToolListAnswer> | null;
    if (closing.signal.aborted || !isOk(response) || typeof answer?.digest !== 'string') return;
    // The harness may have read a list while this request ran, so `held` is asked again.
    if (answer.digest === held.digest) {
      settle();
      current = held;
    } else if (answer.digest !== current.digest && Array.isArray(answer.tools)) {
      takeOver({ digest: answer.digest, tools: answer.tools });
    }
  }

  /** One request at a time; a check that is asked for meanwhile runs after it. */
  async function check(): Promise<void> {
    checkAgain = checking;
    if (checking) return;
    checking = true;
    try {
      await ask();
    } catch {
      // No news.
    } finally {
      checking = false;
    }
    if (checkAgain && !closing.signal.aborted) await check();
  }

  return {
    attach(tools, signal) {
      builtIn = tools;
      current = { digest: toolListDigest(tools), tools };
      runsHere = new Set(tools.map((tool) => tool.name));
      sendSignal = signal;
    },
    read() {
      settle();
      held = current;
      const { added, changed } = diffToolLists(builtIn, held.tools);
      runsHere = new Set(held.tools.map((tool) => tool.name).filter((name) => !added.includes(name) && !changed.includes(name)));
      if (!checkTimer) {
        checkTimer = setInterval(() => void check(), checkMs);
        checkTimer.unref();
      }
      void check();
      return [...held.tools];
    },
    runnerOf(name) {
      if (runsHere.has(name)) return 'here';
      return (held && hasTool(held, name)) || hasTool(current, name) ? 'dashboard' : null;
    },
    async relay(name, args) {
      const failed = (reason: string): CallToolResult => errorResult(`The Overdeck dashboard could not run ${name}: ${reason}`);
      try {
        const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
        const response = await api.request('POST', '/mcp', call, { accept: MCP_ACCEPT, signal: closing.signal });
        const { result, error } = (response.json ?? {}) as { result?: CallToolResult; error?: string | { message?: string } };
        if (isOk(response) && result) return result;
        return failed((typeof error === 'string' ? error : error?.message) ?? `HTTP ${response.status}`);
      } catch (error: unknown) {
        return failed(error instanceof Error ? error.message : String(error));
      }
    },
    close() {
      closing.abort();
      clearInterval(checkTimer);
      clearTimeout(rereadTimer);
    },
  };
}
