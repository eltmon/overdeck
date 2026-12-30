/**
 * PAN-4649 W-5: the MCP tool module core and its read tools, driven through an
 * SDK client over an in-memory transport with a fake dashboard API.
 */
import { describe, expect, it } from 'vitest';

import { ALL_TOOLS } from '../../../../src/lib/mcp/server.js';
import { READ_TOOLS } from '../../../../src/lib/mcp/tools-read.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const SCOPES = ['read:state', 'read:conversations', 'operate'];

describe('MCP read tools (PAN-4649 W-5)', () => {
  it('the read tools are the four FR-5 read rows plus get_plan_usage, listed first by tools/list', async () => {
    expect(READ_TOOLS.map((tool) => tool.name)).toEqual(['list_machines', 'list_conversations', 'search_conversations', 'read_conversation', 'get_plan_usage']);
    const client = await connectClient(fakeApi({}), [...SCOPES, 'approve']);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(ALL_TOOLS.filter((tool) => tool.audience === 'any').map((tool) => tool.name));
    expect(tools.slice(0, READ_TOOLS.length).map((tool) => tool.name)).toEqual(READ_TOOLS.map((tool) => tool.name));
  });

  it('PAN-6054: get_plan_usage proxies GET /api/plan-usage and returns its body', async () => {
    const snapshot = { generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true, providers: [] };
    const api = fakeApi({ 'GET /api/plan-usage': { status: 200, json: snapshot } });
    const client = await connectClient(api, ['read:state']);
    expect(resultJson(await callTool(client, 'get_plan_usage'))).toEqual(snapshot);
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/plan-usage' }]);
  });

  it('PAN-4651 ac29: list_machines returns this machine and a linked one with its state', async () => {
    const machines = [
      { environmentId: 'env-desk-1', label: 'desk', thisMachine: true, state: 'online', load: null, tags: ['linux'] },
      { environmentId: 'env-laptop', label: 'laptop', thisMachine: false, state: 'offline', load: null, tags: [] },
    ];
    const api = fakeApi({ 'GET /api/fleet/machines': { status: 200, json: machines } });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'list_machines'))).toEqual(machines);
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/fleet/machines' }]);
  });

  it('list_conversations calls GET /api/conversations?limit=50 and returns only projected keys', async () => {
    const api = fakeApi({
      'GET /api/conversations?limit=50': {
        status: 200,
        json: [{ name: 'conv-a', title: 'Alpha', harness: 'claude-code', status: 'active', cwd: '/home/x', totalCost: 3, sessionAlive: true, pendingInputCount: 1 }],
      },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'list_conversations');
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/conversations?limit=50' }]);
    expect(resultJson(result)).toEqual([{ name: 'conv-a', title: 'Alpha', harness: 'claude-code', status: 'active', sessionAlive: true, pendingInputCount: 1 }]);
  });

  it('PAN-6230 FR-3: list_conversations returns the project display name beside the registration key', async () => {
    const api = fakeApi({
      'GET /api/conversations?limit=50': {
        status: 200,
        json: [{ name: 'conv-a', projectKey: 'od-registry', projectName: 'overdeck', cwd: '/home/x' }],
      },
    });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'list_conversations'))).toEqual([{ name: 'conv-a', projectKey: 'od-registry', projectName: 'overdeck' }]);
  });

  it('list_conversations rejects an out-of-range limit before any request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'list_conversations', { limit: 500 });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('turns a 403 route answer into a tool error naming the missing scope', async () => {
    const api = fakeApi({ 'GET /api/conversations?limit=50': { status: 403, json: { error: 'insufficient_scope', missingScope: 'read:conversations' } } });
    const client = await connectClient(api, ['read:conversations']);
    const result = await callTool(client, 'list_conversations');
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('HTTP 403: insufficient_scope');
    expect(resultText(result)).toContain('missingScope: read:conversations');
  });

  it('search_conversations returns the conversations array only', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=deploy+fix&limit=20': { status: 200, json: { conversations: [{ name: 'conv-b' }], memory: [{ id: 'm1' }] } },
    });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'search_conversations', { query: 'deploy fix' }))).toEqual([{ name: 'conv-b', projectName: null, projectKey: null }]);
  });

  it('PAN-4651: search_conversations merges the linked machines\' hits with their machine label', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=cache&limit=20': { status: 200, json: { conversations: [{ conversationId: 'conv-b' }] } },
      'GET /api/fleet/search?q=cache&limit=20': { status: 200, json: { machines: [{ label: 'laptop', conversations: [{ conversationId: '@env-laptop/conv-z' }] }] } },
    });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'search_conversations', { query: 'cache' }))).toEqual([
      { conversationId: 'conv-b', projectName: null, projectKey: null },
      { conversationId: '@env-laptop/conv-z', machineLabel: 'laptop', projectName: null, projectKey: null },
    ]);
  });

  it('PAN-6230 FR-3: search_conversations gives the display name as projectName and the registration key as projectKey', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=cache&limit=20': {
        status: 200,
        json: { conversations: [{ conversationId: 'conv-b', projectKey: 'overdeck', projectRegistrationKey: 'od-registry' }] },
      },
      'GET /api/fleet/search?q=cache&limit=20': {
        status: 200,
        json: { machines: [{ label: 'laptop', conversations: [{ conversationId: '@env-laptop/conv-z', projectKey: 'laptop-deck' }] }] },
      },
    });
    const client = await connectClient(api, SCOPES);
    const hits = resultJson(await callTool(client, 'search_conversations', { query: 'cache' })) as Array<Record<string, unknown>>;
    expect(hits).toEqual([
      { conversationId: 'conv-b', projectName: 'overdeck', projectKey: 'od-registry' },
      // A linked machine older than PAN-6230 sends no registration key.
      { conversationId: '@env-laptop/conv-z', machineLabel: 'laptop', projectName: 'laptop-deck', projectKey: null },
    ]);
    expect(hits.some((hit) => 'projectRegistrationKey' in hit)).toBe(false);
  });

  it('PAN-3771: zero hits with a conversationIndex adds a reason block naming the indexed chunk and transcript counts', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=flywheel&limit=20': {
        status: 200,
        json: {
          conversations: [],
          conversationIndex: {
            enabled: true,
            available: true,
            unavailableReason: null,
            chunkCount: 10,
            indexedFileCount: 2,
            lastIndexedAt: null,
            recentFailure: null,
          },
        },
      },
      'GET /api/fleet/search?q=flywheel&limit=20': { status: 200, json: { machines: [] } },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', { query: 'flywheel' });
    expect(result.content).toHaveLength(2);
    expect(JSON.parse(resultText(result))).toEqual([]);
    expect(result.content[1]).toMatchObject({ type: 'text' });
    expect((result.content[1] as { text: string }).text).toContain('in 10 indexed transcript chunks from 2 transcripts');
  });

  it('PAN-2649: search_conversations names the harnesses it could not fully search, beside hits and without hits', async () => {
    const text = "Not fully searched: Pi (folder can't be read).";
    const contentFor = async (conversations: unknown[]) => {
      const api = fakeApi({ 'GET /api/palette/search?q=cache&limit=20': { status: 200, json: { conversations, conversationCoverage: { text, missing: [] } } } });
      return callTool(await connectClient(api, SCOPES), 'search_conversations', { query: 'cache' });
    };
    const found = await contentFor([{ conversationId: 'conv-b' }]);
    expect(JSON.parse(resultText(found))).toHaveLength(1);
    expect(found.content.slice(1)).toEqual([{ type: 'text', text }]);
    expect((((await contentFor([])).content[1]) as { text: string }).text).toContain(text);
  });

  it('PAN-3771: zero hits with no conversationIndex gives the bare no-match sentence', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=zzqqxx&limit=20': { status: 200, json: { conversations: [] } },
      'GET /api/fleet/search?q=zzqqxx&limit=20': { status: 200, json: { machines: [] } },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', { query: 'zzqqxx' });
    expect(result.content).toHaveLength(2);
    expect((result.content[1] as { text: string }).text).toBe('No conversations matched "zzqqxx".');
  });

  it('PAN-6774: zero hits with one answered linked machine labels the local explanation and counts it', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=flywheel&limit=20': {
        status: 200,
        json: {
          conversations: [],
          conversationIndex: {
            enabled: false,
            available: false,
            unavailableReason: null,
            chunkCount: 0,
            indexedFileCount: 0,
            lastIndexedAt: null,
            recentFailure: null,
          },
        },
      },
      'GET /api/fleet/search?q=flywheel&limit=20': { status: 200, json: { machines: [{ label: 'laptop', conversations: [] }] } },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', { query: 'flywheel' });
    expect(result.content).toHaveLength(2);
    expect((result.content[1] as { text: string }).text).toBe(
      'On this machine: No conversations matched "flywheel". Transcript search is off (conversationSearch.enabled is false in ~/.overdeck/config.yaml), so only conversation titles were searched. 1 linked machine also searched its conversations and found no match.',
    );
  });

  it('PAN-6774: zero hits with two answered and one failed linked machine counts both', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=flywheel&limit=20': { status: 200, json: { conversations: [] } },
      'GET /api/fleet/search?q=flywheel&limit=20': {
        status: 200,
        json: {
          machines: [
            { label: 'laptop', conversations: [] },
            { label: 'rig', conversations: [] },
            { label: 'desk', conversations: [], error: 'did not answer within 2.5 s' },
          ],
        },
      },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', { query: 'flywheel' });
    expect(result.content).toHaveLength(2);
    expect((result.content[1] as { text: string }).text.endsWith(
      '2 linked machines also searched their conversations and found no match. 1 linked machine could not be searched.',
    )).toBe(true);
  });

  it('PAN-3771: at least one hit still returns exactly one content block', async () => {
    const api = fakeApi({
      'GET /api/palette/search?q=deploy&limit=20': { status: 200, json: { conversations: [{ name: 'conv-b' }] } },
    });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', { query: 'deploy' });
    expect(result.content).toHaveLength(1);
    expect(resultJson(result)).toEqual([{ name: 'conv-b', projectName: null, projectKey: null }]);
  });

  it('search_conversations requires a query', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'search_conversations', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('query');
    expect(api.calls).toEqual([]);
  });

  it('read_conversation encodes the name and passes before and limit only when given', async () => {
    const api = fakeApi({
      'GET /api/conversations/my%20conv/messages': { status: 200, json: { messages: [] } },
      'GET /api/conversations/my%20conv/messages?before=cur-1&limit=10': { status: 200, json: { messages: [{ id: 1 }] } },
    });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'read_conversation', { conversation: 'my conv' }))).toEqual({ messages: [] });
    expect(resultJson(await callTool(client, 'read_conversation', { conversation: 'my conv', before: 'cur-1', limit: 10 }))).toEqual({ messages: [{ id: 1 }] });
  });

  it('PAN-6469: read_conversation sends limit without before for a small first page', async () => {
    const api = fakeApi({ 'GET /api/conversations/4792/messages?limit=5': { status: 200, json: { messages: [{ id: 1 }] } } });
    const client = await connectClient(api, SCOPES);
    expect(resultJson(await callTool(client, 'read_conversation', { conversation: '4792', limit: 5 }))).toEqual({ messages: [{ id: 1 }] });
  });

  it('PAN-6469: a 404 names the accepted conversation forms', async () => {
    const api = fakeApi({ 'GET /api/conversations/nope/messages': { status: 404, json: { error: 'Conversation not found', lookedUp: 'nope' } } });
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'read_conversation', { conversation: 'nope' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('numeric id');
    expect(resultText(result)).toContain('/conv/<id>');
    expect(resultText(result)).toContain('@<machine>/<name>');
  });

  it('PAN-6469: limit above 200 is rejected before any request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES);
    const result = await callTool(client, 'read_conversation', { conversation: 'x', limit: 201 });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it("PAN-6469: read_conversation's schema caps limit at 200 and names the /conv/<id> form", () => {
    const tool = READ_TOOLS.find((t) => t.name === 'read_conversation')!;
    const schema = tool.inputSchema as { properties: { limit: { maximum: number }; conversation: { description: string } } };
    expect(schema.properties.limit.maximum).toBe(200);
    expect(schema.properties.conversation.description).toContain('/conv/<id>');
    expect(tool.description).toContain('first read');
  });

  it('an unknown tool name is a tool error', async () => {
    const client = await connectClient(fakeApi({}), SCOPES);
    const result = await callTool(client, 'pair_device');
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('Unknown tool pair_device');
  });
});
