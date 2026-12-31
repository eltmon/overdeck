/**
 * PAN-4649 W-9: `pan mcp serve`. Token refusals use the real registry in a
 * temporary OVERDECK_HOME; a valid token serves tools/list over PassThrough
 * stdio, and stdout carries only JSON-RPC lines. PAN-4927 W-MCP1: the token
 * may also come from a 0600 `OVERDECK_MCP_TOKEN_FILE`. PAN-5083 W-6: the
 * stdio transport is observed for MCP usage telemetry before it attaches.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Nothing listens on this port: an agent's token makes the server call the dashboard (PAN-8349). */
const NO_DASHBOARD = 'http://127.0.0.1:9';
let dashboardUrl = NO_DASHBOARD;
vi.mock('../../../src/lib/config.js', () => ({ getDashboardApiUrl: () => dashboardUrl }));

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, revokeAccessToken } = await import('../../../src/lib/access-tokens.js');
const { runMcpServe } = await import('../../../src/cli/commands/mcp.js');
const { McpUsageTelemetry } = await import('../../../src/lib/telemetry/mcp.js');
const { ALL_TOOLS, visibleTools } = await import('../../../src/lib/mcp/server.js');
const { listedTool, toolListDigest } = await import('../../../src/lib/mcp/tool-list.js');
const { _setAgentIsolationEnabledForTests } = await import('../../../src/lib/agent-isolation/config.js');

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let stderr: string[];

function io(env: NodeJS.ProcessEnv) {
  return { env, stdin: new PassThrough(), stdout: new PassThrough(), stderr: (line: string) => { stderr.push(line); } };
}

/** Write `token` to a fresh file under `home` with exactly the given mode (umask-proof). */
async function tokenFile(token: string, mode: number): Promise<string> {
  const path = join(home, `token-${Math.random().toString(36).slice(2)}`);
  await writeFile(path, token);
  await chmod(path, mode);
  return path;
}

/** The exchange the existing "serves tools/list" test used: initialize, then tools/list; returns the listed tool names. */
async function exchangeToolsList(deps: ReturnType<typeof io>): Promise<{ serving: Promise<number>; names: Promise<string[]> }> {
  const lines: string[] = [];
  let buffered = '';
  deps.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    lines.push(...parts.filter((line) => line !== ''));
  });

  const serving = runMcpServe(deps);
  deps.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } },
  })}\n`);
  await vi.waitFor(() => expect(lines.length).toBe(1));
  deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  await vi.waitFor(() => expect(lines.length).toBe(2));

  const names = (async () => {
    const message = JSON.parse(lines[1]!) as { result: { tools?: Array<{ name: string }> } };
    return message.result.tools?.map((tool) => tool.name) ?? [];
  })();
  deps.stdin.end();
  return { serving, names };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4649-mcp-cli-'));
  process.env.OVERDECK_HOME = home;
  _resetAccessTokensForTests();
  stderr = [];
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('pan mcp serve (PAN-4649 W-9)', () => {
  it('exits 1 and names pan token create mcp and OVERDECK_MCP_TOKEN_FILE when neither is set', async () => {
    const deps = io({});
    await expect(runMcpServe(deps)).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('pan token create mcp --scopes read:state,read:conversations,operate');
    expect(stderr.join('\n')).toContain('OVERDECK_MCP_TOKEN_FILE');
  });

  it('refuses an admin token', async () => {
    const { token } = await createAccessToken({ name: 'too-strong', scopes: ['admin'], kind: 'token' });
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN: token }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('cannot carry admin');
  });

  it('refuses a revoked token', async () => {
    const { token, record } = await createAccessToken({ name: 'old', scopes: ['read:conversations'], kind: 'token' });
    await revokeAccessToken(record.id);
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN: token }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('unknown or revoked');
  });

  it('refuses a paired-device credential', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['read:conversations'], kind: 'device' });
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN: token }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('paired device');
  });

  it('serves tools/list on stdout with only JSON-RPC lines, and exits 0 when stdin closes', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:conversations'], kind: 'token' });
    const deps = io({ OVERDECK_MCP_TOKEN: token });
    const lines: string[] = [];
    let buffered = '';
    deps.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const parts = buffered.split('\n');
      buffered = parts.pop() ?? '';
      lines.push(...parts.filter((line) => line !== ''));
    });

    const serving = runMcpServe(deps);
    deps.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } },
    })}\n`);
    await vi.waitFor(() => expect(lines.length).toBe(1));
    deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    await vi.waitFor(() => expect(lines.length).toBe(2));

    const messages = lines.map((line) => JSON.parse(line) as { jsonrpc: string; id: number; result: { tools?: Array<{ name: string }> } });
    for (const message of messages) expect(message.jsonrpc).toBe('2.0');
    expect(messages[1]?.id).toBe(2);
    expect(messages[1]?.result.tools?.map((tool) => tool.name)).toEqual(['list_conversations', 'search_conversations', 'read_conversation', 'list_scheduled', 'list_pending_input']);

    deps.stdin.end();
    await expect(serving).resolves.toBe(0);
    expect(stderr).toEqual([]);
  });

  it('serves from a 0600 OVERDECK_MCP_TOKEN_FILE when OVERDECK_MCP_TOKEN is unset', async () => {
    const { token } = await createAccessToken({ name: 'mcp-file', scopes: ['read:conversations'], kind: 'token' });
    const path = await tokenFile(token, 0o600);
    const deps = io({ OVERDECK_MCP_TOKEN_FILE: path });
    const { serving, names } = await exchangeToolsList(deps);
    await expect(names).resolves.toEqual(['list_conversations', 'search_conversations', 'read_conversation', 'list_scheduled', 'list_pending_input']);
    await expect(serving).resolves.toBe(0);
    expect(stderr).toEqual([]);
  });

  it('refuses a token file with group or other permission bits', async () => {
    const { token } = await createAccessToken({ name: 'mcp-file', scopes: ['read:conversations'], kind: 'token' });
    const path = await tokenFile(token, 0o644);
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN_FILE: path }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('OVERDECK_MCP_TOKEN_FILE must be mode 0600');
  });

  it('prefers OVERDECK_MCP_TOKEN over a revoked OVERDECK_MCP_TOKEN_FILE', async () => {
    const { token: goodToken } = await createAccessToken({ name: 'mcp-env', scopes: ['read:conversations'], kind: 'token' });
    const { token: revokedToken, record } = await createAccessToken({ name: 'mcp-revoked', scopes: ['read:conversations'], kind: 'token' });
    await revokeAccessToken(record.id);
    const path = await tokenFile(revokedToken, 0o600);
    const deps = io({ OVERDECK_MCP_TOKEN: goodToken, OVERDECK_MCP_TOKEN_FILE: path });
    const { serving, names } = await exchangeToolsList(deps);
    await expect(names).resolves.toEqual(['list_conversations', 'search_conversations', 'read_conversation', 'list_scheduled', 'list_pending_input']);
    await expect(serving).resolves.toBe(0);
  });

  it('refuses a nonexistent OVERDECK_MCP_TOKEN_FILE path', async () => {
    const path = join(home, 'does-not-exist');
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN_FILE: path }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('OVERDECK_MCP_TOKEN_FILE could not be read');
  });

  it('refuses an empty OVERDECK_MCP_TOKEN_FILE', async () => {
    const path = await tokenFile('', 0o600);
    await expect(runMcpServe(io({ OVERDECK_MCP_TOKEN_FILE: path }))).resolves.toBe(1);
    expect(stderr.join('\n')).toContain('OVERDECK_MCP_TOKEN_FILE is empty');
  });
});

describe('pan mcp serve usage telemetry (PAN-5083 W-6)', () => {
  function tracked() {
    const capture = vi.fn();
    const usage = new McpUsageTelemetry({ analytics: () => ({ capture }), enabled: () => true, ledgerFile: () => join(home, 'telemetry-mcp-seen.json') });
    return { capture, usage };
  }

  it('records one stdio session for an initialize written before the transport attaches', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:conversations'], kind: 'token' });
    const { capture, usage } = tracked();
    const { serving, names } = await exchangeToolsList(Object.assign(io({ OVERDECK_MCP_TOKEN: token }), { usage }));
    await expect(names).resolves.toEqual(['list_conversations', 'search_conversations', 'read_conversation', 'list_scheduled', 'list_pending_input']);
    await expect(serving).resolves.toBe(0);
    await usage.settled();

    expect(capture.mock.calls).toEqual([
      ['mcp_session_seen', { mcp_surface: 'stdio', mcp_protocol: '2025-06-18', mcp_client: 'other', mcp_auth: 'access_token' }],
    ]);
  });

  it('labels an agent token as agent_token', async () => {
    const { token } = await createAccessToken({
      name: 'agent', scopes: ['read:conversations'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work',
    });
    const { capture, usage } = tracked();
    const { serving } = await exchangeToolsList(Object.assign(io({ OVERDECK_MCP_TOKEN: token }), { usage }));
    await expect(serving).resolves.toBe(0);
    await usage.settled();

    expect(capture.mock.calls).toEqual([
      ['mcp_session_seen', { mcp_surface: 'stdio', mcp_protocol: '2025-06-18', mcp_client: 'other', mcp_auth: 'agent_token' }],
    ]);
  });
});

describe('pan mcp serve isolated-token tool visibility (PAN-6304)', () => {
  afterEach(() => {
    _setAgentIsolationEnabledForTests(null);
  });

  it('with isolation on, a work-role agent token omits search_conversations and list_pending_input, a conversation-role one keeps both', async () => {
    _setAgentIsolationEnabledForTests(true);
    const { token: workToken } = await createAccessToken({
      name: 'work', scopes: ['read:conversations'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work',
    });
    const work = await exchangeToolsList(io({ OVERDECK_MCP_TOKEN: workToken }));
    await expect(work.names).resolves.not.toContain('search_conversations');
    await expect(work.names).resolves.not.toContain('list_pending_input');
    await expect(work.serving).resolves.toBe(0);

    const { token: conversationToken } = await createAccessToken({
      name: 'conv', scopes: ['read:conversations'], kind: 'token', agentId: 'conv-1', agentKind: 'conversation', role: 'conversation',
    });
    const conversation = await exchangeToolsList(io({ OVERDECK_MCP_TOKEN: conversationToken }));
    await expect(conversation.names).resolves.toContain('search_conversations');
    await expect(conversation.names).resolves.toContain('list_pending_input');
    await expect(conversation.serving).resolves.toBe(0);
  });

  it('with isolation off, a work-role agent token still sees search_conversations and list_pending_input', async () => {
    _setAgentIsolationEnabledForTests(false);
    const { token } = await createAccessToken({
      name: 'work', scopes: ['read:conversations'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work',
    });
    const { names, serving } = await exchangeToolsList(io({ OVERDECK_MCP_TOKEN: token }));
    await expect(names).resolves.toContain('search_conversations');
    await expect(names).resolves.toContain('list_pending_input');
    await expect(serving).resolves.toBe(0);
  });
});

describe('pan mcp serve follows the dashboard after an update (PAN-8349)', () => {
  const scopes = ['read:conversations'] as const;
  const builtIn = visibleTools({ scopes, isAgent: true, isolated: false }, ALL_TOOLS).map(listedTool);
  const added = { name: 'made_by_the_update', description: 'New.', inputSchema: { type: 'object' as const }, annotations: {} };
  let tools = builtIn;
  let asked: string[] = [];
  let waiting: (() => void)[] = [];
  /** Looks at the condition again after each request and each message, so no clock decides the result. */
  async function until(met: () => boolean): Promise<void> {
    while (!met()) await new Promise<void>((resolve) => { waiting.push(resolve); });
  }
  function changed(): void {
    const woken = waiting;
    waiting = [];
    for (const wake of woken) wake();
  }
  const dashboard = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      asked.push(request.url ?? '');
      changed();
      const send = (status: number, json: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      const message = JSON.parse(body) as { digest?: string; params?: { name: string; arguments: unknown } };
      if (request.url === '/api/self/mcp-tools') {
        const digest = toolListDigest(tools);
        send(200, message.digest === digest ? { digest } : { digest, tools });
      } else if (request.headers.accept !== 'application/json, text/event-stream') {
        send(406, { error: 'Not Acceptable' });
      } else {
        send(200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(message.params) }] } });
      }
    });
  });

  beforeEach(async () => {
    tools = builtIn;
    asked = [];
    waiting = [];
    _setAgentIsolationEnabledForTests(false);
    await new Promise<void>((resolve) => { dashboard.listen(0, '127.0.0.1', resolve); });
    dashboardUrl = `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    dashboardUrl = NO_DASHBOARD;
    _setAgentIsolationEnabledForTests(null);
    dashboard.closeAllConnections();
    await new Promise((resolve) => { dashboard.close(resolve); });
  });

  /** A running `pan mcp serve`: `ask` sends one request, `seen` holds every message it wrote. */
  async function serve(token: string) {
    const deps = { ...io({ OVERDECK_MCP_TOKEN: token }), follow: { checkMs: 20, rereadMs: 5_000 } };
    const seen: { id?: number; method?: string; result?: Record<string, unknown> }[] = [];
    let buffered = '';
    deps.stdout.on('data', (chunk: Buffer) => {
      const parts = (buffered + chunk.toString('utf8')).split('\n');
      buffered = parts.pop() ?? '';
      seen.push(...parts.map((line) => JSON.parse(line) as (typeof seen)[number]));
      changed();
    });
    const serving = runMcpServe(deps);
    let id = 0;
    async function ask(method: string, params: unknown = {}) {
      id += 1;
      const mine = id;
      deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: mine, method, params })}\n`);
      await until(() => seen.some((message) => message.id === mine));
      return seen.find((message) => message.id === mine)!.result!;
    }
    const start = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } });
    deps.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return { ask, seen, capabilities: start['capabilities'], stop: () => { deps.stdin.end(); return serving; } };
  }

  it('tells the same session about a new tool, lists it and calls it', async () => {
    const { token } = await createAccessToken({ name: 'agent', scopes: [...scopes], kind: 'token', agentId: 'otter', agentKind: 'conversation', role: 'conversation' });
    const { ask, seen, capabilities, stop } = await serve(token);
    expect(capabilities).toEqual({ tools: { listChanged: true } });
    await expect(ask('tools/list')).resolves.toEqual({ tools: builtIn });
    const notices = () => seen.filter((message) => message.method).map((message) => message.method);
    await until(() => asked.length > 2);
    expect(notices()).toEqual([]);

    tools = [...builtIn, added];
    await until(() => notices().length > 0);
    expect(notices()).toEqual(['notifications/tools/list_changed']);
    await expect(ask('tools/list')).resolves.toEqual({ tools });
    const result = await ask('tools/call', { name: added.name, arguments: { a: 1 } });
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ name: added.name, arguments: { a: 1 } }) }] });
    await expect(stop()).resolves.toBe(0);
    expect(stderr).toEqual([]);
  });

  it('keeps a fixed list for a token the user made', async () => {
    const { token } = await createAccessToken({ name: 'mine', scopes: [...scopes], kind: 'token' });
    const { ask, capabilities, stop } = await serve(token);
    expect(capabilities).toEqual({ tools: {} });
    await ask('tools/list');
    await expect(stop()).resolves.toBe(0);
    expect(asked).toEqual([]);
  });
});
