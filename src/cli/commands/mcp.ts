/**
 * `pan mcp serve` — serve the Overdeck MCP tool module over stdio (PAN-4649
 * FR-7). See configuration/mcp.mdx.
 *
 * The token comes from `OVERDECK_MCP_TOKEN`, or, when that is unset, the
 * 0600 file named by `OVERDECK_MCP_TOKEN_FILE` (PAN-4927 D-7): managed agents
 * get the file, never the token in a launcher or argv (D-4649-7). The
 * command verifies it against the local registry before serving, so a bad
 * token fails at start: it must be known, not revoked, `kind: 'token'`, and
 * without `admin` (MCP is always fenced, D-21). Each tool then calls the
 * dashboard at `getDashboardApiUrl()` with that token, so the route-scope
 * table judges every call.
 *
 * For an agent's token the server follows the tool list of the dashboard after
 * an update (PAN-8349, `src/lib/mcp/tool-follow.ts`).
 *
 * stdout carries only JSON-RPC (NFR-6); every diagnostic goes to stderr.
 *
 * The transport is observed for MCP usage telemetry before `connect`, so an
 * `initialize` buffered on stdin is still seen (PAN-5083).
 *
 * `src/cli/index.ts` imports this module at startup to register the verb, so
 * it imports only Commander types, `./mcp-oauth.js` (`pan mcp oauth`,
 * PAN-4945) and `./mcp-connector.js` (`pan mcp connector`, PAN-4950), each
 * itself type-only at load, statically. Everything else loads inside the handler.
 */
import type { Readable, Writable } from 'node:stream';
import type { Command } from 'commander';

import type { ToolFollowTimings } from '../../lib/mcp/tool-follow.js';
import type { McpUsageTelemetry } from '../../lib/telemetry/mcp.js';

import { registerMcpConnectorCommands } from './mcp-connector.js';
import { registerMcpOAuthCommands } from './mcp-oauth.js';

export interface McpServeDeps {
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: Writable;
  stderr: (line: string) => void;
  /** PAN-5083: MCP usage telemetry; defaults to the process tracker. */
  usage?: McpUsageTelemetry;
  /** PAN-8349: how often the tool list is compared with the dashboard's; tests shorten it. */
  follow?: ToolFollowTimings;
}

const CREATE_HINT = 'pan token create mcp --scopes read:state,read:conversations,operate';

type ReadServeTokenResult = { ok: true; token: string } | { ok: false };

/**
 * The token for `pan mcp serve`: `OVERDECK_MCP_TOKEN` when set, else the
 * 0600 file named by `OVERDECK_MCP_TOKEN_FILE` (PAN-4927 D-5, D-6). Reads the
 * file through one handle, so the mode checked is the mode of the bytes read.
 */
async function readServeToken(deps: McpServeDeps): Promise<ReadServeTokenResult> {
  const fromEnv = deps.env['OVERDECK_MCP_TOKEN']?.trim();
  if (fromEnv) return { ok: true, token: fromEnv };

  const path = deps.env['OVERDECK_MCP_TOKEN_FILE']?.trim();
  if (!path) {
    deps.stderr(`OVERDECK_MCP_TOKEN or OVERDECK_MCP_TOKEN_FILE is not set. Create a token with: ${CREATE_HINT}`);
    return { ok: false };
  }

  const { open } = await import('node:fs/promises');
  let handle;
  try {
    handle = await open(path, 'r');
    const { mode } = await handle.stat();
    if ((mode & 0o077) !== 0) {
      deps.stderr(`OVERDECK_MCP_TOKEN_FILE must be mode 0600 (it is 0${(mode & 0o777).toString(8)}). Fix it with: chmod 600 ${path}`);
      return { ok: false };
    }
    const token = (await handle.readFile('utf8')).trim();
    if (!token) {
      deps.stderr(`OVERDECK_MCP_TOKEN_FILE is empty: ${path}`);
      return { ok: false };
    }
    return { ok: true, token };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    deps.stderr(`OVERDECK_MCP_TOKEN_FILE could not be read: ${message}`);
    return { ok: false };
  } finally {
    await handle?.close();
  }
}

/** Resolves 1 on a refused token; otherwise serves until stdin closes, then 0. */
export async function runMcpServe(deps: McpServeDeps): Promise<number> {
  const read = await readServeToken(deps);
  if (!read.ok) return 1;
  const token = read.token;

  const { refreshAccessTokens, verifyAccessToken } = await import('../../lib/access-tokens.js');
  await refreshAccessTokens();
  const verified = verifyAccessToken(token);
  if (!verified.ok) {
    deps.stderr(`OVERDECK_MCP_TOKEN is refused: the token is unknown or revoked. Create a token with: ${CREATE_HINT}`);
    return 1;
  }
  const { record } = verified;
  if (record.kind !== 'token') {
    deps.stderr('OVERDECK_MCP_TOKEN is refused: a paired device credential cannot drive MCP.');
    return 1;
  }
  if (record.scopes.includes('admin')) {
    deps.stderr(`OVERDECK_MCP_TOKEN is refused: MCP tokens cannot carry admin. Create a token with: ${CREATE_HINT}`);
    return 1;
  }

  const [
    { StdioServerTransport },
    { getDashboardApiUrl },
    { createFetchDashboardApi },
    { createOverdeckMcpServer, hasAgentId },
    { createToolFollower },
    { mcpUsageTelemetry, observeMcpTransport },
    { mcpAuthForToken },
    { agentIsolationEnabled, isIsolatedAgentCredential },
    { OVERDECK_MANAGED_BOT },
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('../../lib/config.js'),
    import('../../lib/mcp/dashboard-api.js'),
    import('../../lib/mcp/server.js'),
    import('../../lib/mcp/tool-follow.js'),
    import('../../lib/telemetry/mcp.js'),
    import('../../lib/telemetry/mcp-classify.js'),
    import('../../lib/agent-isolation/config.js'),
    import('../../lib/mcp/overdeck-mcp-args.js'),
  ]);
  const usage = deps.usage ?? mcpUsageTelemetry;
  const label = { surface: 'stdio', auth: mcpAuthForToken(record), callerKey: 'stdio' } as const;
  // PAN-6304: computed once at start, not re-checked per request — a stdio server serves one caller for its whole life.
  const isolated = isIsolatedAgentCredential(record) && agentIsolationEnabled();
  const api = createFetchDashboardApi({ baseUrl: getDashboardApiUrl(), token });
  const isAgent = hasAgentId(record);
  const isManagedBot = process.env[OVERDECK_MANAGED_BOT] === '1';
  // PAN-8349: `/api/self/*` takes only agent tokens, and the fence of a managed bot allows no such call.
  const follower = isAgent && !isManagedBot ? createToolFollower({ api, ...deps.follow }) : undefined;
  const server = createOverdeckMcpServer({ api, scopes: record.scopes, isAgent, isolated, isManagedBot }, undefined, { label, telemetry: usage }, follower);
  const closed = new Promise<void>((resolve) => {
    deps.stdin.once('end', resolve);
    deps.stdin.once('close', resolve);
  });
  const transport = new StdioServerTransport(deps.stdin, deps.stdout);
  observeMcpTransport(transport, label, usage);
  await server.connect(transport);
  await closed;
  await server.close();
  return 0;
}

export function registerMcpCommands(program: Command): void {
  const mcp = program.command('mcp').description('Serve Overdeck to MCP clients (see configuration/mcp.mdx)');
  mcp
    .command('serve')
    .description('Serve Overdeck as an MCP server over stdio (token from OVERDECK_MCP_TOKEN or OVERDECK_MCP_TOKEN_FILE; see configuration/mcp.mdx)')
    .action(async () => {
      const code = await runMcpServe({
        env: process.env,
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: (line) => process.stderr.write(`${line}\n`),
      });
      const { exitCli } = await import('../exit.js');
      await exitCli(code);
    });
  registerMcpOAuthCommands(mcp);
  registerMcpConnectorCommands(mcp, () => program.version() ?? 'unknown');
}
