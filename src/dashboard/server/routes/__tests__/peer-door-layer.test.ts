/**
 * PAN-7886: requests of other people's apps through the real request gate, the real door and the real approval gate, with
 * stubbed deliveries; and the MCP tool `send_message` of an app that signed in.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Option, type Scope } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ primary: true, message: vi.fn(), agent: vi.fn() }));
vi.mock('../../../../lib/boot-gates.js', async (original) => ({ ...(await original<object>()), hostsMachineLinks: () => mocks.primary }));
vi.mock('../../../../lib/overdeck/conversation-message.js', async (original) => ({ ...(await original<object>()), handleConversationMessage: mocks.message }));
vi.mock('../agents/messaging.js', () => ({ handleAgentMessage: mocks.agent }));
vi.mock('../../services/gate-owners.js', async (original) => ({ ...(await original<object>()), githubOwner: async () => ({ id: '1', name: 'ed' }) }));
vi.mock('../../services/approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));

const oldHome = process.env.OVERDECK_HOME;
const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, revokeAccessToken } = await import('../../../../lib/access-tokens.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { sayPeerOwner } = await import('../../../../lib/overdeck/peer-owner-records.js');
const { jsonResponse } = await import('../../http-helpers.js');
const { ensureInternalToken } = await import('../../../../lib/internal-token.js');
const { remoteRequestGateLayer } = await import('../../remote-request-gate.js');
const { approvalGate: gate } = await import('../../services/approval-gate.js');
const { makeMcpRouteLayer } = await import('../mcp.js');
const { peerDoorLayer } = await import('../peer-door-layer.js');

const SIGNED_IN = `odc_${'a'.repeat(32)}`;
const PAGE = { kind: 'root-session' } as never;
const reached = vi.fn();
const routes = HttpRouter.add('*', '/api/*', Effect.sync(() => { reached(); return HttpServerResponse.text('{}'); }));
let home: string;

/** The server's own layers live as long as `use`. */
type Send = (path: string, token: string, body: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;
async function withServer(use: (send: Send) => Promise<void>): Promise<void> {
  const mcp = makeMcpRouteLayer({
    // The tool calls the dashboard with the token of its caller, as the live client does over HTTP.
    makeApi: (token) => ({ request: async (_method: string, path: string, body?: unknown) => send(path, token, body) }),
  });
  const layers = Layer.mergeAll(remoteRequestGateLayer, routes, mcp, peerDoorLayer) as Layer.Layer<never, never, never>;
  let send: Send = async () => { throw new Error('the server is not up'); };
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const handler = (yield* HttpRouter.toHttpEffect(layers)) as Effect.Effect<unknown, never, HttpServerRequest.HttpServerRequest | Scope.Scope>;
    send = async (path, token, body) => {
      const request = HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, {
        method: 'POST', body: JSON.stringify(body),
        headers: { host: 'localhost:3011', authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      })).modify({ remoteAddress: Option.some('127.0.0.1') });
      const response = await Effect.runPromise(Effect.scoped(Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request))) as { status: number; body: { body?: Uint8Array } };
      const text = response.body.body ? new TextDecoder().decode(response.body.body) : '{}';
      return { status: response.status, json: JSON.parse(text) as Record<string, unknown> };
    };
    yield* Effect.promise(() => use(send));
  })));
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7886-layer-'));
  process.env.OVERDECK_HOME = home;
  mkdirSync(join(home, 'agents', 'agent-pan-1'), { recursive: true });
  writeFileSync(join(home, 'agents', 'agent-pan-1', 'state.json'), JSON.stringify({ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', workspace: home, harness: 'claude-code', status: 'running' }));
  _resetAccessTokensForTests();
  ensureInternalToken();
  vi.clearAllMocks();
  mocks.primary = true;
  mocks.message.mockImplementation(async () => jsonResponse({ success: true }));
  mocks.agent.mockImplementation(async () => jsonResponse({ success: true }));
  createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: home, harness: 'claude-code' });
});
afterEach(async () => {
  await gate.idle();
  vi.restoreAllMocks();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

async function foreignApp(more: object = {}, scopes: readonly string[] = ['admin']) {
  const created = await createAccessToken({ name: 'Her app', kind: 'token', scopes: scopes as never, ...more });
  const { oauthClientId } = created.record;
  sayPeerOwner(oauthClientId ? `oauth:${oauthClientId}` : `token:${created.record.id}`, 'other', 1);
  return { id: created.record.id, token: created.token };
}
const entries = async () => ((await gate.list(PAGE)).body as { entries: Array<{ id: string; revision: number; text: string; writerId: string }> }).entries;
async function approve() {
  const [entry] = await entries();
  return gate.approve(PAGE, entry!.id, { revision: entry!.revision });
}

describe('a message through the request gate', () => {
  it('ac1, ac2: waits without its route, and is then delivered once in the name of the app', async () => {
    const { id, token } = await foreignApp();
    await withServer(async (send) => {
      expect(await send('/api/conversations/lead/message', token, { message: 'hi' })).toEqual({ status: 202, json: expect.objectContaining({ waiting: true, code: 'waits-for-approval' }) });
      expect(mocks.message).not.toHaveBeenCalled();
      expect((await approve()).status).toBe(200);
      expect(mocks.message).toHaveBeenCalledExactlyOnceWith('lead', { message: 'hi' }, expect.objectContaining({ sender: { id: `token:${id}` }, authorizeComposerCommand: undefined }));

      await send('/api/agents/agent-pan-1/tell', token, { message: 'you too' });
      expect((await approve()).status).toBe(200);
      const [agent, text, confirmation, options] = mocks.agent.mock.calls[0]!;
      expect([agent, text, confirmation, options.from]).toEqual(['agent-pan-1', 'you too', undefined, { sender: { id: `token:${id}` }, closesDecision: false }]);
      expect(options.authorizeComposerCommand()).toBe(false);
    });
    expect(reached).not.toHaveBeenCalled();
  });

  it('ac1: of the MCP tool send_message of an app that signed in ends in the same entry', async () => {
    const { token } = await foreignApp({ oauthClientId: SIGNED_IN, oauthFamilyId: '1'.repeat(32), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, ['read:conversations', 'tell']);
    await withServer(async (send) => {
      const answer = await send('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { conversation: 'lead', message: 'hi' } } });
      expect(answer.status).toBe(200);
      const { isError, content } = answer.json['result'] as { isError?: boolean; content: Array<{ text: string }> };
      expect(isError).toBeFalsy();
      expect(content[0]!.text).toMatch(/"waiting":\s*true/);
      expect(await entries()).toEqual([expect.objectContaining({ text: 'hi', writerId: `oauth:${SIGNED_IN}` })]);
      expect(mocks.message).not.toHaveBeenCalled();
    });
  });

  it('ac4: ends with the last credential of the app', async () => {
    const { id, token } = await foreignApp();
    await withServer(async (send) => {
      await send('/api/conversations/lead/message', token, { message: 'hi' });
      expect(await entries()).toHaveLength(1);
      await revokeAccessToken(id);
      expect(await entries()).toEqual([]);
    });
  });

  it('is kept by nobody in a peer dashboard or after the server stopped', async () => {
    const { token } = await foreignApp();
    mocks.primary = false;
    await withServer(async (send) => {
      expect(await send('/api/conversations/lead/message', token, { message: 'hi' })).toEqual({ status: 503, json: expect.objectContaining({ code: 'gate-not-here' }) });
    });
    mocks.primary = true;
    await withServer(async () => undefined);
    const { heldRequestHandler } = await import('../../foreign-peer-fence.js');
    expect(heldRequestHandler()).toBeNull();
    expect(mocks.message).not.toHaveBeenCalled();
  });
});
