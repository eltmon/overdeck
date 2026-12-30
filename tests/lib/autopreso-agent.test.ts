/**
 * PAN-7814 — the whiteboard agent with the real `ai` and `@ai-sdk/openai`; only
 * `fetch` is replaced. A turn must send its tools and apply the answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWhiteboardAgent, runWhiteboardWarmupOnce, type AutoPresoAgentSettings } from '../../src/autopreso/agent.js';
import type { AutoPresoSession } from '../../src/autopreso/session.js';

const SETTINGS: AutoPresoAgentSettings = { autopreso: { provider: 'ollama', model: 'test-model' } };

function session(): AutoPresoSession {
  return { elements: [], canvasDirtyForAgent: true } as unknown as AutoPresoSession;
}

/** A Responses API answer with one tool call, or with none. */
function stubModel(call?: { name: string; arguments: unknown }) {
  const output = call
    ? [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: call.name, arguments: JSON.stringify(call.arguments), status: 'completed' }]
    : [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'UNDERSTOOD', annotations: [] }] }];
  const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({
    id: 'resp_1',
    created_at: 0,
    model: 'test-model',
    output,
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchFn);
  return fetchFn;
}

function sentBody(fetchFn: ReturnType<typeof stubModel>) {
  return JSON.parse(fetchFn.mock.calls[0][1]!.body as string) as {
    input: Array<{ role: string; content: unknown }>;
    tools?: Array<{ type: string; name: string; parameters: { type: string; properties: Record<string, unknown>; required: string[] } }>;
  };
}

describe('autopreso whiteboard agent', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('puts the element of whiteboard_overwrite on the board', async () => {
    stubModel({ name: 'whiteboard_overwrite', arguments: { elements: [{ id: 'client', type: 'rectangle', x: 10, y: 20 }] } });
    const board = session();

    const elements = await runWhiteboardAgent('Draw a box.', board, SETTINGS);

    expect(elements).toMatchObject([{ id: 'client', type: 'rectangle', x: 10, y: 20 }]);
    expect(board.elements).toBe(elements);
    expect(board.canvasDirtyForAgent).toBe(false);
  });

  it('adds one element for whiteboard_apply with insert_after line 1 on an empty board', async () => {
    stubModel({ name: 'whiteboard_apply', arguments: { ops: [{ action: 'insert_after', lineNumber: 1, element: { id: 'server', type: 'ellipse' } }] } });
    const board = session();

    const elements = await runWhiteboardAgent('Add a server.', board, SETTINGS);

    expect(elements).toMatchObject([{ id: 'server', type: 'ellipse' }]);
  });

  it('sends one request that names both tools with their schemas and the whiteboard as system text', async () => {
    const fetchFn = stubModel({ name: 'whiteboard_overwrite', arguments: { elements: [] } });

    await runWhiteboardAgent('Clear the board.', session(), SETTINGS);

    expect(fetchFn).toHaveBeenCalledOnce();
    const body = sentBody(fetchFn);
    expect(body.tools).toMatchObject([
      { type: 'function', name: 'whiteboard_apply', parameters: { type: 'object', required: ['ops'] } },
      { type: 'function', name: 'whiteboard_overwrite', parameters: { type: 'object', required: ['elements'] } },
    ]);
    expect(body.tools![0]!.parameters.properties).toHaveProperty('ops');
    expect(body.tools![0]!.parameters.properties).toHaveProperty('viewport');
    expect(body.tools![1]!.parameters.properties).toHaveProperty('elements');
    expect(body.input[0]!.role).toBe('system');
    expect(body.input[0]!.content).toContain('Current whiteboard:\n(empty whiteboard)');
  });

  it('warms up with the same system text and no tools', async () => {
    const turn = stubModel({ name: 'whiteboard_overwrite', arguments: { elements: [] } });
    await runWhiteboardAgent('Clear the board.', session(), SETTINGS);
    const turnSystem = sentBody(turn).input[0];

    const warmup = stubModel();
    await runWhiteboardWarmupOnce(session(), SETTINGS);

    expect(warmup).toHaveBeenCalledOnce();
    const body = sentBody(warmup);
    expect(body.input[0]).toEqual(turnSystem);
    expect(body.tools ?? []).toEqual([]);
  });
});
