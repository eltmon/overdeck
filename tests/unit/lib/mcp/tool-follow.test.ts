/**
 * PAN-8349 WI-2: a running tool server follows the dashboard's tool list. An SDK `Client` plays the harness, and the
 * real handler of `POST /api/self/mcp-tools` answers the reports.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getHarnessBehavior, KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleMcpTools } from '../../../../src/dashboard/server/routes/self-mcp-tools.js';
import type { DashboardApi, DashboardApiResponse } from '../../../../src/lib/mcp/dashboard-api.js';
import { createOverdeckMcpServer, type OverdeckTool } from '../../../../src/lib/mcp/server.js';
import { createToolFollower } from '../../../../src/lib/mcp/tool-follow.js';
import type { ToolListReport } from '../../../../src/lib/mcp/tool-list.js';
import { forgetToolReport, readOutdatedTools } from '../../../../src/lib/overdeck/mcp-tool-reports.js';
import { resultText } from './harness.js';

const SESSION = 'conv-otter';
const CHECK_MS = 60_000;
const REREAD_MS = 10_000;

function tool(name: string, over: Partial<OverdeckTool> = {}): OverdeckTool {
  return {
    name, title: name, description: `Does ${name}.`, inputSchema: { type: 'object', properties: {} }, scope: 'read:state', audience: 'any',
    run: async () => ({ content: [{ type: 'text', text: `${name} ran here` }] }), ...over,
  };
}

const KEPT = tool('kept');
const OLD = tool('old');
const NEW = tool('new');
const BUILT_IN = [KEPT, OLD];

/** A dashboard with its own tools. `down` fails every request. */
function fakeDashboard() {
  const state = {
    tools: BUILT_IN,
    down: false,
    reports: [] as ToolListReport[],
    relayed: [] as { name: string; accept: string | undefined }[],
    mcp: (name: string): DashboardApiResponse => ({ status: 200, json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: `${name} ran on the dashboard` }] } } }),
  };
  const api: DashboardApi = {
    async request(_method, path, body, init) {
      if (state.down) throw new Error('Overdeck dashboard unreachable');
      if (path === '/mcp') {
        const { name } = (body as { params: { name: string } }).params;
        state.relayed.push({ name, accept: init?.accept });
        return state.mcp(name);
      }
      state.reports.push(body as ToolListReport);
      const { status, body: answer } = handleMcpTools(
        { kind: 'token', tokenId: 't', scopes: ['read:state'], agentId: 'otter', agentKind: 'conversation', role: 'conversation' },
        JSON.stringify(body),
        { tools: state.tools, caller: { getAgentState: () => null, getConversationByName: () => ({ cwd: '/p', tmuxSession: SESSION, issueId: null }) } },
      );
      return { status, json: JSON.parse(JSON.stringify(answer)) };
    },
  };
  return { state, api };
}

/** A harness in a running session. `rereads`: whether it asks for the list again after the signal. */
async function session(rereads: boolean) {
  const { state, api } = fakeDashboard();
  const noteToolCall = vi.fn();
  const server = createOverdeckMcpServer(
    { api, scopes: ['read:state'], isAgent: true }, BUILT_IN,
    { label: { surface: 'stdio', auth: 'access_token', callerKey: 'stdio' }, telemetry: { noteToolCall } as never },
    createToolFollower({ api }),
  );
  const client = new Client({ name: 'test', version: '0.0.0' });
  const harness = {
    state, client, noteToolCall, signals: 0, tools: [] as string[],
    async list() { harness.tools = (await client.listTools()).tools.map(({ name }) => name); },
    async call(name: string) { return (await client.callTool({ name, arguments: {} })) as CallToolResult; },
    async pass(ms: number) { await vi.advanceTimersByTimeAsync(ms); },
  };
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    harness.signals += 1;
    if (rereads) await harness.list();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return harness;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  forgetToolReport(SESSION);
  vi.useRealTimers();
});

/** What each harness did on 2026-12-31 (configuration/harnesses.mdx). Measure a new harness before you add its row. */
const MEASURED: Partial<Record<RuntimeName, 'live' | 'restart'>> = {
  'claude-code': 'live',
  antigravity: 'live',
  opencode: 'live',
  acp: 'live',
  codex: 'restart',
  grok: 'restart',
};

describe('each harness after an update', () => {
  it('has a measured row when it gets the overdeck server', () => {
    const gets = [...KNOWN_HARNESSES].filter((name) => getHarnessBehavior(name as RuntimeName).capabilities.overdeckMcp);
    expect(Object.keys(MEASURED).sort()).toEqual(gets.sort());
  });

  it.each(Object.entries(MEASURED))('%s: %s', async (_name, result) => {
    const harness = await session(result === 'live');
    await harness.list();
    harness.state.tools = [KEPT, tool('old', { description: 'Changed.' }), NEW];
    await harness.pass(CHECK_MS + REREAD_MS);
    expect(harness.signals).toBe(1);
    if (result === 'live') {
      expect(harness.tools).toEqual(['kept', 'old', 'new']);
      expect(resultText(await harness.call('new'))).toBe('new ran on the dashboard');
      expect(readOutdatedTools(SESSION)).toBeNull();
    } else {
      expect(harness.tools).toEqual(['kept', 'old']);
      expect(readOutdatedTools(SESSION)).toEqual({ added: ['new'], changed: ['old'] });
    }
  });
});

describe('the follower', () => {
  it('reports after the harness read the list and then once a minute, and sends no signal for the same list', async () => {
    const harness = await session(true);
    await harness.pass(CHECK_MS);
    expect(harness.state.reports).toHaveLength(0);
    await harness.list();
    await harness.pass(0);
    expect(harness.state.reports).toHaveLength(1);
    await harness.pass(2 * CHECK_MS);
    expect(harness.state.reports).toHaveLength(3);
    expect(harness.signals).toBe(0);
    expect(resultText(await harness.call('kept'))).toBe('kept ran here');
  });

  it('keeps its own tools while the dashboard is down, and follows when it is back', async () => {
    const harness = await session(true);
    harness.state.down = true;
    await harness.list();
    await harness.pass(3 * CHECK_MS);
    expect(harness.signals).toBe(0);
    expect(resultText(await harness.call('kept'))).toBe('kept ran here');
    harness.state.down = false;
    harness.state.tools = [...BUILT_IN, NEW];
    await harness.pass(CHECK_MS);
    expect(harness.tools).toEqual(['kept', 'old', 'new']);
  });

  it('takes a removed tool away, without an outdated report', async () => {
    const harness = await session(false);
    await harness.list();
    harness.state.tools = [KEPT];
    await harness.pass(CHECK_MS + REREAD_MS);
    expect(harness.signals).toBe(1);
    expect(readOutdatedTools(SESSION)).toBeNull();
    await harness.list();
    expect(harness.tools).toEqual(['kept']);
    expect(resultText(await harness.call('old'))).toBe('Unknown tool old');
  });

  it('signals each new list once, and clears the report when the harness reads late', async () => {
    const harness = await session(false);
    await harness.list();
    harness.state.tools = [...BUILT_IN, NEW];
    await harness.pass(5 * CHECK_MS);
    expect(harness.signals).toBe(1);
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new'], changed: [] });
    harness.state.tools = [...BUILT_IN, NEW, tool('newer')];
    await harness.pass(CHECK_MS + REREAD_MS);
    expect(harness.signals).toBe(2);
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new', 'newer'], changed: [] });
    await harness.list();
    await harness.pass(0);
    expect(readOutdatedTools(SESSION)).toBeNull();
    expect(harness.tools).toEqual(['kept', 'old', 'new', 'newer']);
  });

  it('goes back to the list the harness holds when an update brings it back', async () => {
    const harness = await session(false);
    await harness.list();
    harness.state.tools = [...BUILT_IN, NEW];
    await harness.pass(CHECK_MS + REREAD_MS);
    harness.state.tools = BUILT_IN;
    await harness.pass(CHECK_MS);
    expect(harness.signals).toBe(1);
    expect(harness.state.reports.at(-1)?.outdated?.added).toEqual(['new']);
    await harness.pass(CHECK_MS);
    expect(harness.state.reports.at(-1)?.outdated).toBeNull();
    expect(readOutdatedTools(SESSION)).toBeNull();
    expect(resultText(await harness.call('new'))).toBe('Unknown tool new');
  });
});

describe('who runs a call', () => {
  it('runs its own definition here, and relays an added or changed tool once the harness holds it', async () => {
    const harness = await session(false);
    expect(resultText(await harness.call('old'))).toBe('old ran here');
    await harness.list();
    harness.state.tools = [KEPT, tool('old', { description: 'Changed.' }), NEW];
    await harness.pass(CHECK_MS);
    expect(resultText(await harness.call('old'))).toBe('old ran here');
    expect(resultText(await harness.call('new'))).toBe('new ran on the dashboard');
    await harness.list();
    expect(resultText(await harness.call('kept'))).toBe('kept ran here');
    expect(resultText(await harness.call('old'))).toBe('old ran on the dashboard');
    expect(harness.state.relayed).toEqual(['new', 'old'].map((name) => ({ name, accept: 'application/json, text/event-stream' })));
    // `/mcp` counts the relayed calls.
    expect(harness.noteToolCall.mock.calls.map(([, name]) => name)).toEqual(['old', 'old', 'kept']);
  });

  it('names the tool and the reason when a relay fails', async () => {
    const harness = await session(true);
    await harness.list();
    harness.state.tools = [...BUILT_IN, NEW];
    await harness.pass(CHECK_MS);
    const answers: [DashboardApiResponse, string][] = [
      [{ status: 503, json: { error: 'dashboard session token not configured' } }, 'dashboard session token not configured'],
      [{ status: 200, json: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'broken' } } }, 'broken'],
      [{ status: 502, json: null }, 'HTTP 502'],
    ];
    for (const [answer, reason] of answers) {
      harness.state.mcp = () => answer;
      expect(await harness.call('new')).toEqual({ isError: true, content: [{ type: 'text', text: `The Overdeck dashboard could not run new: ${reason}` }] });
    }
    harness.state.down = true;
    expect(await harness.call('new')).toMatchObject({ isError: true, content: [{ text: 'The Overdeck dashboard could not run new: Overdeck dashboard unreachable' }] });
  });
});
