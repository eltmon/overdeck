/**
 * PAN-7886: requests of other people's apps through the real request gate, the real door and the real approval gate, with
 * stubbed deliveries; and the MCP tool `send_message` of an app that signed in.
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Option, type Scope } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  primary: true, message: vi.fn(), agent: vi.fn(),
  conversation: vi.fn(), workConversation: vi.fn(), workWorker: vi.fn(), workLane: vi.fn(), workIssue: vi.fn(),
  fleetConversation: vi.fn(), fleetWorker: vi.fn(), fleetIssue: vi.fn(), worker: vi.fn(), lane: vi.fn(),
}));
vi.mock('../../../../lib/overdeck/conversation-runtime.js', async (original) => ({ ...(await original<object>()), handleConversationCreate: mocks.conversation }));
vi.mock('../../../../lib/deft/issue-pipeline.js', async (original) => ({ ...(await original<object>()), isDeftPipelineIssue: async () => true }));
vi.mock('../machines-work.js', async (original) => ({ ...(await original<object>()), handleWorkConversation: mocks.workConversation, handleWorkWorker: mocks.workWorker, handleWorkIssueStart: mocks.workIssue }));
vi.mock('../machines-work-lanes.js', async (original) => ({ ...(await original<object>()), handleWorkLaneLaunch: mocks.workLane }));
vi.mock('../fleet-work.js', async (original) => ({ ...(await original<object>()), handleFleetConversation: mocks.fleetConversation, handleFleetWorker: mocks.fleetWorker, handleFleetIssueStart: mocks.fleetIssue }));
vi.mock('../workers.js', async (original) => ({ ...(await original<object>()), startWorkerFromBody: mocks.worker }));
vi.mock('../lanes.js', async (original) => ({ ...(await original<object>()), handleLaneLaunch: mocks.lane }));
vi.mock('../../../../lib/boot-gates.js', async (original) => ({ ...(await original<object>()), hostsMachineLinks: () => mocks.primary }));
vi.mock('../../../../lib/overdeck/conversation-message.js', async (original) => ({ ...(await original<object>()), handleConversationMessage: mocks.message }));
vi.mock('../agents/messaging.js', async (original) => ({ ...(await original<object>()), handleAgentMessage: mocks.agent }));
vi.mock('../../services/gate-owners.js', async (original) => ({ ...(await original<object>()), githubOwner: async () => ({ id: '1', name: 'ed' }) }));
vi.mock('../../services/approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));

const oldHome = process.env.OVERDECK_HOME;
const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, MACHINE_TOKEN_SCOPES, revokeAccessToken } = await import('../../../../lib/access-tokens.js');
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
  for (const door of ['conversation', 'workConversation', 'workWorker', 'workLane', 'fleetConversation', 'fleetWorker', 'lane'] as const) mocks[door].mockImplementation(async () => jsonResponse({}, { status: 201 }));
  for (const door of ['workIssue', 'fleetIssue'] as const) mocks[door].mockImplementation(() => Effect.succeed(jsonResponse({})));
  mocks.worker.mockResolvedValue({ status: 200, body: {} });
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

  it('held-answers.ac2: does not resolve an open Deft escalation, which would name the operator', async () => {
    const fixtures = new URL('../../../../lib/deft/__tests__/fixtures/directive/.deft/escalations/', import.meta.url).pathname;
    const open = join(home, '.deft', 'escalations');
    cpSync(fixtures, open, { recursive: true });
    const before = readdirSync(open).map((file) => readFileSync(join(open, file), 'utf8'));
    const { pendingQuestionsOfSession } = await import('../agents/permissions.js');
    const asked = (await pendingQuestionsOfSession('agent-pan-1')).find(({ toolId }) => toolId.startsWith('deft-escalation:'));
    expect(asked).toBeDefined();
    const { token } = await foreignApp();
    await withServer(async (send) => {
      expect(await send('/api/agents/agent-pan-1/answer-question', token, { answers: ['Approve'], toolUseId: asked!.toolId })).toEqual({ status: 403, json: expect.objectContaining({ code: 'owner-only' }) });
      expect(await entries()).toEqual([]);
    });
    expect(readdirSync(open).map((file) => readFileSync(join(open, file), 'utf8'))).toEqual(before);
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

describe('a start through the request gate', () => {
  const ORIGIN = { gitOrigin: 'acme/app' };
  const WORKER = { issueId: 'PAN-12', prompt: 'Fix it' };
  const LANE = { parent: 'lead', role: 'builder', brief: 'Build it', key: 'a' };
  const OWNER_LANE = { ...ORIGIN, name: 'l', run: 'r', key: 'a', role: 'builder', brief: 'Build it', briefHeader: 'h', title: 't', model: 'm', harness: 'claude-code', iteration: 1 };
  const here = expect.objectContaining({ localOnly: true, mayCreateFly: false });
  const unknown = { startedBy: 'unknown' };

  async function foreignMachine() {
    const created = await createAccessToken({ name: 'machine:desk', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey: 'd4'.repeat(32), environmentId: 'env-desk', access: 'operator' });
    sayPeerOwner('machine:env-desk', 'other', 1);
    return created.record;
  }

  it.each([
    ['/api/fleet/conversations', { message: 'hi' }, 'fleetConversation', [{ message: 'hi' }, expect.objectContaining({ localOnly: true, mayCreateFly: false, startOrigin: unknown })]],
    ['/api/conversations', { message: 'hi' }, 'conversation', [{ message: 'hi' }, expect.objectContaining({ startOrigin: unknown })]],
    ['/api/fleet/workers', WORKER, 'fleetWorker', [WORKER, here]],
    ['/api/workers', WORKER, 'worker', [WORKER, expect.any(Function), null, {}, expect.objectContaining({ kind: 'token' })]],
    ['/api/fleet/issues/PAN-12/start', {}, 'fleetIssue', ['PAN-12', {}, here, expect.anything()]],
    ['/api/lanes', LANE, 'lane', [LANE, { viaChannel: true, caller: here }]],
  ] as const)('ac1, ac3: %s of an app waits, and then its handler runs once', async (path, body, door, args) => {
    const { token } = await foreignApp();
    await withServer(async (send) => {
      expect((await send(path, token, body)).status).toBe(202);
      expect(mocks[door]).not.toHaveBeenCalled();
      expect((await approve()).status).toBe(200);
      expect(mocks[door]).toHaveBeenCalledExactlyOnceWith(...args);
    });
    expect(reached).not.toHaveBeenCalled();
  });

  it.each([
    ['conversations', { ...ORIGIN, message: 'hi' }, 'workConversation'],
    ['workers', { ...ORIGIN, ...WORKER }, 'workWorker'],
    ['lanes', OWNER_LANE, 'workLane'],
    ['issues/PAN-12/start', ORIGIN, 'workIssue'],
  ] as const)('ac1, ac3: %s of a machine waits, and then its handler runs once with the access of the machine', async (path, body, door) => {
    const { id, scopes } = await foreignMachine();
    const { foreignPeerDecision, heldRequestHandler } = await import('../../foreign-peer-fence.js');
    // A machine comes through its secure channel, which this stack has not; the gate hands its request over in this way.
    const credential = { kind: 'machine', tokenId: id, environmentId: 'env-desk', scopes, actor: 'operator', access: 'operator' } as const;
    const held = foreignPeerDecision(credential, 'POST', `/api/machines/work/${path}`, 'operate');
    if (held === null || held === 'refuse') throw new Error(`${path} is not held`);
    await withServer(async () => {
      expect((await heldRequestHandler()!(held, body)).status).toBe(202);
      expect(mocks[door]).not.toHaveBeenCalled();
      expect((await approve()).status).toBe(200);
      const rest = door === 'workIssue' ? ['PAN-12', body, expect.anything()] : [body];
      expect(mocks[door]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'machine', environmentId: 'env-desk' }), ...rest);
      for (const wrong of [{ ...body, gitOrigin: 7 }, { ...body, machine: 'laptop' }]) expect((await heldRequestHandler()!(held, wrong)).status).toBe(400);
      expect(await entries()).toEqual([]);
    });
  });

  it.each<[string, string, object]>([
    ['a wanted capability', '/api/fleet/workers', { ...WORKER, capabilities: ['gpu'] }],
    ['another computer', '/api/fleet/conversations', { message: 'hi', machine: 'auto' }],
    ['no message', '/api/fleet/conversations', {}],
    ['a model that is no text', '/api/conversations', { message: 'hi', model: 7 }],
    ['an issue id that is none', '/api/conversations', { message: 'hi', issueId: '../x' }],
    ['tags that are none', '/api/fleet/issues/PAN-12/start', { needs: 7 }],
    ['no issue', '/api/fleet/issues/twelve/start', {}],
    ['a worker without words', '/api/workers', { issueId: 'PAN-12' }],
    ['a parent that is none', '/api/fleet/workers', { ...WORKER, parentId: 'a b' }],
    ['a space before the issue', '/api/fleet/issues/%20PAN-12/start', {}],
    ['a lane without a role', '/api/lanes', { ...LANE, role: undefined }],
  ])('ac4: with %s gets 400 at once and makes no entry', async (_case, path, body) => {
    const { token } = await foreignApp();
    await withServer(async (send) => {
      expect(await send(path, token, body)).toEqual({ status: 400, json: { error: expect.any(String) } });
      expect(await entries()).toEqual([]);
    });
  });
});
