/**
 * PAN-4650 WI-6: on the owner, an agent on a linked machine reads conversations
 * but never changes them (D-4650-7), and a machine credential arriving over a
 * channel cannot use the linked-conversation proxy prefix (no chained hops).
 * PAN-6231: the fence refuses every write that is not one of its open doors.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
  MACHINE_TOKEN_SCOPES,
  scopeSatisfies,
} from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import type { ChannelMarker } from '../channel-peer.js';
import { linkActorFence } from '../link-fence.js';
import { chainedHopRefusal } from '../linked-conversation-proxy.js';
import { remoteGateRejection } from '../remote-request-gate.js';
import { ROUTE_SCOPES } from '../route-scopes.js';
import { _resetDashboardSessionTokenForTests, type DashboardCredential } from '../routes/dashboard-auth.js';

const KEY = 'd4'.repeat(32);
const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: KEY, pairingId: null };
const originalHome = process.env.OVERDECK_HOME;

let home: string;
let token: string;

function request(method: string, path: string, actor: string) {
  return HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'x-overdeck-link-actor': actor },
  })).modify({ remoteAddress: Option.some(`link:${KEY.slice(0, 16)}`) });
}

function machine(actor: DashboardCredential extends infer C ? C extends { kind: 'machine'; actor: infer A } ? A : never : never): DashboardCredential {
  return { kind: 'machine', tokenId: 't', environmentId: 'env-laptop', scopes: MACHINE_TOKEN_SCOPES('operator'), actor, access: 'operator' };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4650-link-fence-'));
  closeOverdeckDatabase();
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'link-fence-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  token = (await createAccessToken({
    name: 'machine:laptop', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'),
    machineKey: KEY, environmentId: 'env-laptop', access: 'operator',
  })).token;
});

afterEach(async () => {
  closeOverdeckDatabase();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('agent fence (PAN-4650 D-4650-7)', () => {
  it('ac5: an agent actor gets 403 agent-fenced on a message POST and passes on a messages GET', () => {
    expect(remoteGateRejection(request('POST', '/api/conversations/x/message', 'agent:agent-pan-1'), LINK)).toEqual({ status: 403, code: 'agent-fenced' });
    expect(remoteGateRejection(request('GET', '/api/conversations/x/messages', 'agent:agent-pan-1'), LINK)).toBeNull();
  });

  it('lets the operator actor change conversations', () => {
    expect(remoteGateRejection(request('POST', '/api/conversations/x/message', 'operator'), LINK)).toBeNull();
    expect(remoteGateRejection(request('POST', '/api/conversations/x/stop', 'operator'), LINK)).toBeNull();
  });

  it('FR-3: lets the operator actor reach the remote-control reads and writes of a conversation', () => {
    for (const [method, path] of [
      ['GET', '/api/conversations/x/attachments/shot.png'],
      ['GET', '/api/conversations/x/tool-body/toolu_1'],
      ['GET', '/api/conversations/x/tool-body/toolu_1/pictures/0'],
      ['GET', '/api/conversations/x/diffs/full'],
      ['POST', '/api/conversations/x/switch-model'],
      ['POST', '/api/conversations/x/compact'],
      ['POST', '/api/conversations/x/resume'],
      ['POST', '/api/conversations/x/upload-image'],
    ] as const) {
      expect(remoteGateRejection(request(method, path, 'operator'), LINK), `${method} ${path}`).toBeNull();
    }
    expect(remoteGateRejection(request('POST', '/api/conversations/x/compact', 'agent:agent-pan-1'), LINK)).toEqual({ status: 403, code: 'agent-fenced' });
  });

  it('ac4: a machine credential over a channel cannot use the proxy prefix (PAN-4651: the proxy refuses, no-chained-hops)', () => {
    // PAN-4651 D-4651-17: the gate now judges the prefix by its inner route, so the
    // proxy's own channel check is what stops a hop to a third machine.
    expect(remoteGateRejection(request('POST', '/api/conversations/@desk/conv-x/message', 'operator'), LINK)).toBeNull();
    expect(remoteGateRejection(request('GET', '/api/conversations/%40desk%2Fconv-x/messages', 'operator'), LINK)).toBeNull();
    expect(chainedHopRefusal(LINK)?.status).toBe(403);
    expect(chainedHopRefusal(null)).toBeNull();
  });

  it('PAN-8317: refuses the sign-in of a conversation for every method, also one that its machine started', () => {
    const agent = machine({ agentId: 'agent-pan-1' });
    const own = { conversationStartedBy: () => 'env-laptop' };
    expect(linkActorFence(agent, 'POST', '/api/conversations/x/stop', own)).toBeNull();
    for (const method of ['GET', 'HEAD', 'POST']) for (const path of ['/api/conversations/x/sign-in', '/api/conversations/x/Sign-In/']) {
      expect(linkActorFence(agent, method, path, own), `${method} ${path}`).toBe('agent-fenced');
      expect(linkActorFence(machine('operator'), method, path, own), `${method} ${path}`).toBeNull();
    }
  });

  it('PAN-8467: refuses the trial of the first day, also to read', () => {
    const agent = machine({ agentId: 'agent-pan-1' });
    for (const [method, path] of [['GET', '/api/trial'], ['HEAD', '/API/Trial/'], ['POST', '/api/trial/start'], ['POST', '/api/trial/delete']] as const) {
      expect(linkActorFence(agent, method, path), `${method} ${path}`).toBe('agent-fenced');
    }
  });

  it('fences agent actors from terminals, forwards and conversation writes, and leaves other credentials alone', () => {
    const agent = machine({ agentId: 'agent-pan-1' });
    expect(linkActorFence(agent, 'GET', '/ws/terminal')).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/ws/forward')).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/ws/browser-tunnel')).toBe('agent-fenced');
    // PAN-6047 WI-17: the machine door's stop is refused to agent actors; its list is a read.
    expect(linkActorFence(agent, 'POST', '/api/machines/dev-servers/stop')).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/api/machines/dev-servers')).toBeNull();
    expect(linkActorFence(machine('operator'), 'GET', '/ws/browser-tunnel')).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/conversations')).toBe('agent-fenced');
    expect(linkActorFence(agent, 'DELETE', '/api/conversations/x/scheduled-messages/1')).toBe('agent-fenced');
    expect(linkActorFence(agent, 'HEAD', '/api/conversations/x')).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/lanes')).toBe('agent-fenced');
    expect(linkActorFence(machine('operator'), 'GET', '/ws/terminal')).toBeNull();
    expect(linkActorFence({ kind: 'root-session' }, 'POST', '/api/conversations/x/message')).toBeNull();
  });
});

describe('provenance fence (PAN-4651 D-4651-2)', () => {
  const startedBy: Record<string, string> = { 'conv-a': 'env-laptop', 'conv-c': 'env-desk' };
  const deps = { conversationStartedBy: (name: string) => startedBy[name] ?? null };
  const agentOf = (environmentId: string): DashboardCredential => ({
    kind: 'machine', tokenId: 't', environmentId, scopes: MACHINE_TOKEN_SCOPES('operator'), actor: { agentId: 'agent-pan-1' }, access: 'operator',
  });

  it('ac1: an agent actor changes only conversations its own machine started', () => {
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/conv-a/message', deps)).toBeNull();
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/conv-a/stop', deps)).toBeNull();
    expect(linkActorFence(agentOf('env-other'), 'POST', '/api/conversations/conv-a/message', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/conv-c/message', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/conv-b/message', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'DELETE', '/api/conversations', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/@desk/conv-a/message', deps)).toBe('agent-fenced');
  });

  it('PAN-6948: a numeric conversation id is fenced like any other unowned name, for every write action', () => {
    for (const action of ['message', 'stop', 'abort', 'plan-action']) {
      expect(linkActorFence(agentOf('env-laptop'), 'POST', `/api/conversations/42/${action}`, deps), action).toBe('agent-fenced');
    }
  });

  it('PAN-6985: an agent actor cannot link even a conversation its own machine started; an operator actor can', () => {
    expect(linkActorFence(agentOf('env-laptop'), 'PATCH', '/api/conversations/conv-a/issue', deps)).toBe('agent-fenced');
    expect(linkActorFence(machine('operator'), 'PATCH', '/api/conversations/conv-a/issue', deps)).toBeNull();
  });

  it('ac2: work-door creates pass; bare creates, the project door, terminals and forwards stay refused', () => {
    const agent = agentOf('env-laptop');
    expect(linkActorFence(agent, 'POST', '/api/machines/work/conversations', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/machines/work/workers', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/machines/work/issues/PAN-7/start', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/workers/agent-pan-7-w1/stop', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/machines/work/projects', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/conversations', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/workers', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/lanes', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/ws/terminal', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/ws/forward', deps)).toBe('agent-fenced');
  });

  it('PAN-4638 FR-11: an agent actor may not reap a lane here; the owner lane doors pass', () => {
    const agent = agentOf('env-laptop');
    expect(linkActorFence(agent, 'POST', '/api/lanes/x/reap', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/api/lanes/x', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/machines/work/lanes', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/machines/work/lanes/x/reap', deps)).toBeNull();
    expect(linkActorFence(agent, 'GET', '/api/machines/work/lanes/x/status', deps)).toBeNull();
    expect(linkActorFence(machine('operator'), 'POST', '/api/lanes/x/reap', deps)).toBeNull();
  });

  it('PAN-4638: an agent actor stops only lanes its own machine started', () => {
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/conv-a/stop', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/conv-conv-a/stop', deps)).toBeNull();
    const stripped = { conversationStartedBy: (name: string) => (name === 'a' ? 'env-laptop' : null) };
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/a/stop', stripped)).toBeNull();
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/conv-a/stop', stripped)).toBeNull();
    expect(linkActorFence(agentOf('env-other'), 'POST', '/api/lanes/conv-a/stop', deps)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/unknown-lane/stop', deps)).toBe('agent-fenced');
    expect(linkActorFence(machine('operator'), 'POST', '/api/lanes/unknown-lane/stop', deps)).toBeNull();
  });

  it('PAN-6258: owning conv-<x> never authorizes a stop of <x>', () => {
    const owns: Record<string, string> = { 'conv-foo': 'env-laptop', foo: 'env-desk' };
    const prefixed = { conversationStartedBy: (name: string) => owns[name] ?? null };
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/conv-foo/stop', prefixed)).toBe('agent-fenced');
    expect(linkActorFence(agentOf('env-desk'), 'POST', '/api/lanes/conv-foo/stop', prefixed)).toBeNull();
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/lanes/conv-/stop', prefixed)).toBe('agent-fenced');
  });

  it('ac3: an operator actor keeps every right, provenance or not', () => {
    const operator = machine('operator');
    expect(linkActorFence(operator, 'POST', '/api/conversations/conv-b/message', deps)).toBeNull();
    expect(linkActorFence(operator, 'POST', '/api/conversations', deps)).toBeNull();
    expect(linkActorFence(operator, 'POST', '/api/machines/work/projects', deps)).toBeNull();
  });

  it('fails closed when the provenance read throws', () => {
    const broken = { conversationStartedBy: () => { throw new Error('db unavailable'); } };
    expect(linkActorFence(agentOf('env-laptop'), 'POST', '/api/conversations/conv-a/message', broken)).toBe('agent-fenced');
  });

  it('the remote request gate reads the provenance door by default', async () => {
    const { createConversation } = await import('../../../lib/overdeck/conversations.js');
    const { markConversationStartedBy } = await import('../../../lib/overdeck/conversation-provenance.js');
    createConversation({ name: 'conv-linked', tmuxSession: 'conv-linked', cwd: home, harness: 'claude-code' });
    markConversationStartedBy('conv-linked', 'env-laptop');
    expect(remoteGateRejection(request('POST', '/api/conversations/conv-linked/message', 'agent:agent-pan-1'), LINK)).toBeNull();
    expect(remoteGateRejection(request('POST', '/api/conversations/conv-unstamped/message', 'agent:agent-pan-1'), LINK)).toEqual({ status: 403, code: 'agent-fenced' });
  });

  it('PAN-5747: the gate looks provenance up by the name in the case the client sent', async () => {
    const { createConversation } = await import('../../../lib/overdeck/conversations.js');
    const { markConversationStartedBy } = await import('../../../lib/overdeck/conversation-provenance.js');
    createConversation({ name: 'Conv-Mixed', tmuxSession: 'Conv-Mixed', cwd: home, harness: 'claude-code' });
    markConversationStartedBy('Conv-Mixed', 'env-laptop');
    expect(remoteGateRejection(request('POST', '/api/conversations/Conv-Mixed/message', 'agent:agent-pan-1'), LINK)).toBeNull();
    // The router matches fixed segments case-insensitively, so the fence does too.
    expect(remoteGateRejection(request('POST', '/API/Conversations/Conv-Mixed/message', 'agent:agent-pan-1'), LINK)).toBeNull();
    expect(remoteGateRejection(request('POST', '/api/conversations/conv-mixed/message', 'agent:agent-pan-1'), LINK)).toEqual({ status: 403, code: 'agent-fenced' });
  });

  it('PAN-5747: fixed segments match in any case; names keep theirs', () => {
    const agent = agentOf('env-laptop');
    const mixed = { conversationStartedBy: (name: string) => (name === 'Lane-A' || name === 'Conv-A' ? 'env-laptop' : null) };
    expect(linkActorFence(agent, 'POST', '/API/Conversations', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/Api/Lanes/x/Reap', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'GET', '/WS/Terminal', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/LANES/Lane-A/STOP', mixed)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/lanes/lane-a/stop', mixed)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/conversations/Conv-A/message', mixed)).toBeNull();
  });
});

describe('writes outside the open doors (PAN-6231)', () => {
  const deps = { conversationStartedBy: (name: string) => (name === 'mine' ? 'env-laptop' : null) };
  const agent: DashboardCredential = {
    kind: 'machine', tokenId: 't', environmentId: 'env-laptop', scopes: MACHINE_TOKEN_SCOPES('operator'), actor: { agentId: 'agent-pan-1' }, access: 'operator',
  };
  const fencedOperator: DashboardCredential = {
    kind: 'machine', tokenId: 't', environmentId: 'env-laptop', scopes: MACHINE_TOKEN_SCOPES('agent-fenced'), actor: { agentId: 'operator-fenced' }, access: 'agent-fenced',
  };
  const writes = [
    ['POST', '/api/agents/conv-foo/message'],
    ['POST', '/api/agents/agent-pan-1/tell'],
    ['POST', '/api/agents/agent-pan-1/send-now'],
    ['POST', '/api/skills/packs'],
    ['PUT', '/api/skills/overrides'],
    ['POST', '/api/usage-limit-hold/resume-all'],
    ['POST', '/api/backend-restart-recovery/stop'],
    ['POST', '/api/plan-usage/refresh'],
    ['POST', '/api/orders'],
    ['POST', '/api/agents/agent-pan-1/answer-question'],
  ] as const;

  it('refuses an agent actor on writes to agents, shared skills, recovery holds, plan usage and order books', () => {
    for (const [method, path] of writes) {
      expect(linkActorFence(agent, method, path, deps), `${method} ${path}`).toBe('agent-fenced');
      expect(linkActorFence(fencedOperator, method, path, deps), `fenced link ${method} ${path}`).toBe('agent-fenced');
    }
  });

  it('refuses an agent actor on a write to a route the fence does not name', () => {
    for (const [method, path] of [
      ['POST', '/api/a-route-added-later'],
      ['PUT', '/api/settings'],
      ['PATCH', '/api/machines/work/conversations'],
      ['DELETE', '/api/machines/some-link'],
      ['POST', '/api/machines/work/issues/PAN-7/start/again'],
      ['POST', '/api/workers/agent-pan-7-w1/stop/'],
      ['OPTIONS', '/api/skills/packs'],
    ] as const) {
      expect(linkActorFence(agent, method, path, deps), `${method} ${path}`).toBe('agent-fenced');
    }
  });

  it('still lets an agent actor read every one of those routes', () => {
    for (const [, path] of writes) {
      expect(linkActorFence(agent, 'GET', path, deps), path).toBeNull();
      expect(linkActorFence(agent, 'HEAD', path, deps), path).toBeNull();
    }
  });

  it('leaves an operator actor on an operator-level link alone', () => {
    for (const [method, path] of writes) expect(linkActorFence(machine('operator'), method, path, deps), `${method} ${path}`).toBeNull();
  });

  it('a message to an agent is judged as a write to the conversation it names', () => {
    for (const verb of ['message', 'tell', 'send-now']) {
      expect(linkActorFence(agent, 'POST', `/api/agents/conv-mine/${verb}`, deps), verb).toBeNull();
      expect(linkActorFence(agent, 'POST', `/api/agents/conv-theirs/${verb}`, deps), verb).toBe('agent-fenced');
      // An id without the prefix names an agent, never the conversation of that name.
      expect(linkActorFence(agent, 'POST', `/api/agents/mine/${verb}`, deps), verb).toBe('agent-fenced');
    }
    // The route writes to the session of the conversation named after the prefix, so only that name is looked up.
    const prefixed = { conversationStartedBy: (name: string) => (name === 'conv-mine' ? 'env-laptop' : null) };
    expect(linkActorFence(agent, 'POST', '/api/agents/conv-mine/message', prefixed)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/api/agents/conv-/message', deps)).toBe('agent-fenced');
    expect(linkActorFence(agent, 'POST', '/API/Agents/conv-mine/Message', deps)).toBeNull();
    expect(linkActorFence(agent, 'POST', '/api/agents/Conv-mine/message', deps)).toBe('agent-fenced');
  });

  it('keeps the peer unlink notice and the update door, which their handlers judge', () => {
    expect(linkActorFence(fencedOperator, 'DELETE', '/api/machines/self', deps)).toBeNull();
    expect(linkActorFence(fencedOperator, 'POST', '/api/versions/self/update', deps)).toBeNull();
    expect(linkActorFence(fencedOperator, 'DELETE', '/api/versions/self/update', deps)).toBeNull();
  });

  it('the remote request gate refuses those writes for an agent stamp and admits the operator stamp', () => {
    for (const [method, path] of writes) {
      expect(remoteGateRejection(request(method, path, 'agent:agent-pan-1'), LINK), `${method} ${path}`).toEqual({ status: 403, code: 'agent-fenced' });
      expect(remoteGateRejection(request(method, path, 'operator'), LINK), `${method} ${path}`).toBeNull();
    }
  });
});

/**
 * Every non-GET route a machine token's scopes reach, and what the fence does with it for an
 * agent actor. A new row fails this test until it is classified:
 * - refused: the fence refuses it, whatever the caller's machine started;
 * - handler: the fence lets it through because the route judges the caller itself;
 * - provenance: the fence lets it through only for a conversation the caller's machine started.
 */
type LinkRouteClass = 'refused' | { allowed: 'handler' | 'provenance'; because: string };

const WORK_DOOR: LinkRouteClass = { allowed: 'handler', because: 'a work door: machine credential only, and it stamps the asking machine on what it starts' };
const OWN_LANE_DOOR: LinkRouteClass = { allowed: 'handler', because: 'the owner lane door answers unknown-lane unless the caller\'s machine started the lane' };
const OWN_CONVERSATION: LinkRouteClass = { allowed: 'provenance', because: 'a write to a conversation the caller\'s machine started' };
const OWN_CONVERSATION_MESSAGE: LinkRouteClass = { allowed: 'provenance', because: 'a message to conv-<name>, a conversation the caller\'s machine started' };
const UPDATE_DOOR: LinkRouteClass = { allowed: 'handler', because: 'the handler answers a non-operator actor fleet-update-forbidden, which Update all reads' };

const LINK_AGENT_ROUTE_CLASS: Record<string, LinkRouteClass> = {
  'POST /api/questions': 'refused',
  'POST /api/questions/:id/resolve': 'refused',
  'POST /api/questions/:id/answer': 'refused',
  'POST /api/questions/:id/dismiss': 'refused',
  'POST /api/to-approve/notice-seen': 'refused',
  'POST /api/to-approve/:id/approve': 'refused',
  'POST /api/to-approve/:id/decline': 'refused',
  'POST /api/to-approve/:id/automatic': 'refused',
  'POST /api/to-approve/:id/hold': 'refused',
  'POST /api/to-approve/:id/answer-first': 'refused',
  'POST /api/to-approve/people': 'refused',
  'POST /api/agents/:id/message': OWN_CONVERSATION_MESSAGE,
  'POST /api/agents/:id/tell': OWN_CONVERSATION_MESSAGE,
  'POST /api/agents/:id/send-now': OWN_CONVERSATION_MESSAGE,
  'POST /api/conversations/:name/message': OWN_CONVERSATION,
  'POST /api/conversations/:name/message/cancel': OWN_CONVERSATION,
  'POST /api/conversations/:name/rewind': OWN_CONVERSATION,
  'POST /api/conversations/:name/send-now': OWN_CONVERSATION,
  'POST /api/conversations/:name/kickoff': OWN_CONVERSATION,
  'POST /api/conversations/:name/scheduled-messages': OWN_CONVERSATION,
  'PATCH /api/conversations/:name/scheduled-messages/:id': OWN_CONVERSATION,
  'DELETE /api/conversations/:name/scheduled-messages/:id': OWN_CONVERSATION,
  'POST /api/conversations/:name/schedules': OWN_CONVERSATION,
  'PATCH /api/conversations/:name/schedules/:id': OWN_CONVERSATION,
  'DELETE /api/conversations/:name/schedules/:id': OWN_CONVERSATION,
  'POST /api/conversations/:id/permission': OWN_CONVERSATION,
  'POST /api/conversations/:id/pane-choice': OWN_CONVERSATION,
  'POST /api/conversations/:id/pi-ask-answer': OWN_CONVERSATION,
  'POST /api/conversations/:id/codex-approval': OWN_CONVERSATION,
  'POST /api/conversations/:name/plan-action': OWN_CONVERSATION,
  'POST /api/agents/:id/answer-question': 'refused',
  'POST /api/agents/:id/plan-action': 'refused',
  'POST /api/agents/:id/permissions/:requestId/respond': 'refused',
  'POST /api/conversations': 'refused',
  // PAN-6363: bot tasks address bots signed in to this machine only (D-20); a linked machine's agent never sends, claims or reports one.
  'POST /api/bot-tasks': 'refused',
  'POST /api/bot-tasks/:id/claim': 'refused',
  'POST /api/bot-tasks/:id/report': 'refused',
  // PAN-8187: a linked computer's operator can get a grant; its agents cannot ask.
  'POST /api/managed-bots/:id/requests': 'refused',
  'POST /api/managed-bots/jobs/:id/stop': 'refused',
  'POST /api/managed-bots/grants/:id/revoke': 'refused',
  'POST /api/managed-bots/effects': 'refused',
  'POST /api/managed-bots/effects/:id/decide': 'refused',
  'POST /api/managed-bots/:id/chats': 'refused',
  'POST /api/managed-bots/chats/:id/messages': 'refused',
  'POST /api/managed-bots/chats/:id/files': 'refused',
  'POST /api/managed-bots/chats/:id/invite': 'refused',
  'POST /api/managed-bots/chats/:id/remove': 'refused',
  'POST /api/managed-bots/chats/:id/state': 'refused',
  // PAN-8198: the operator of a linked computer may be invited and sit in a room; its agents may not.
  'POST /api/managed-bots/invites/accept': 'refused',
  'POST /api/managed-bots/:id/shared': 'refused',
  'POST /api/managed-bots/handoffs': 'refused',
  'POST /api/managed-bots/handoffs/:id/cancel': 'refused',
  'POST /api/managed-bots/rooms/:id/posts': 'refused',
  'POST /api/managed-bots/rooms/:id/files': 'refused',
  'POST /api/managed-bots/rooms/:id/stop': 'refused',
  'POST /api/managed-bots/rooms/:id/delete': 'refused',
  'POST /api/managed-bots/:id/memory': 'refused',
  'POST /api/managed-bots/memory/:id/change': 'refused',
  'POST /api/managed-bots/tools/:id/revoke': 'refused',
  'POST /api/managed-bots/suggestions': 'refused',
  'POST /api/managed-bots/suggestions/:id/decide': 'refused',
  'POST /api/managed-bots/:id/items': 'refused',
  'POST /api/managed-bots/items/:id/change': 'refused',
  'POST /api/managed-bots/items/:id/state': 'refused',
  'POST /api/managed-bots/:id/work': 'refused',
  'POST /api/managed-bots/layout': 'refused',
  'POST /api/managed-bots/:id/specialist': 'refused', // PAN-8199: the same
  'POST /api/managed-bots/work/:id/stop': 'refused',
  'POST /api/managed-bots/:id/rules/preview': 'refused',
  'POST /api/managed-bots/:id/rules': 'refused',
  'POST /api/managed-bots/rules/:id/change': 'refused',
  'POST /api/workers': 'refused',
  'POST /api/conversations/:name/stop': OWN_CONVERSATION,
  'POST /api/conversations/:name/abort': OWN_CONVERSATION,
  'POST /api/conversations/:name/archive': OWN_CONVERSATION,
  'POST /api/conversations/:name/unarchive': OWN_CONVERSATION,
  'POST /api/lanes': 'refused',
  'POST /api/lanes/:name/stop': { allowed: 'provenance', because: 'a lane stop is a write to a conversation the caller\'s machine started' },
  'DELETE /api/machines/self': { allowed: 'handler', because: 'a linked machine revokes its own token; the route takes a machine credential only' },
  'POST /api/machines/work/conversations': WORK_DOOR,
  'POST /api/machines/work/bot-turns': 'refused',
  'POST /api/machines/work/bot-turns/stop': 'refused',
  'POST /api/machines/work/bot-turns/delete': 'refused',
  'POST /api/machines/work/bot-handoffs/check': 'refused',
  'POST /api/machines/work/bot-handoffs': 'refused',
  'POST /api/machines/work/bot-handoffs/:id/cancel': 'refused',
  'POST /api/machines/work/bot-handoffs/:id/delete': 'refused',
  'POST /api/machines/work/workers': WORK_DOOR,
  'POST /api/machines/work/issues/:id/start': WORK_DOOR,
  'POST /api/fleet/placement': 'refused',
  'POST /api/fleet/conversations': 'refused',
  'POST /api/fleet/workers': 'refused',
  'POST /api/fleet/workers/:id/stop': 'refused',
  'POST /api/fleet/issues/:id/start': 'refused',
  'POST /api/machines/work/projects': 'refused',
  'POST /api/machines/work/lanes': WORK_DOOR,
  'POST /api/machines/work/lanes/:name/reap': OWN_LANE_DOOR,
  'POST /api/workers/:id/stop': { allowed: 'handler', because: 'the stop route refuses an agent actor unless worker.json says its machine started the worker' },
  'POST /api/self/workers': 'refused',
  'POST /api/agent-directory/log/:id/cancel': 'refused',
  // PAN-8214: a playbook runs on the computer whose operator or agent asked for it.
  'POST /api/playbooks/preview': 'refused',
  'POST /api/playbooks/runs': 'refused',
  'POST /api/playbooks/runs/:id/retry': 'refused',
  'POST /api/playbooks/runs/:id/cancel': 'refused',
  'POST /api/self/workers/:id/stop': 'refused',
  'POST /api/self/lanes': 'refused',
  'POST /api/self/skills': 'refused',
  'POST /api/self/lanes/wait': 'refused',
  'POST /api/self/lanes/report': 'refused',
  'POST /api/self/tasks/claim': 'refused',
  'POST /api/self/tasks/done': 'refused',
  'POST /api/self/tasks/block': 'refused',
  'POST /api/self/done': 'refused',
  'POST /api/self/handoff': 'refused',
  'POST /api/self/worker-report': 'refused',
  'POST /api/agents/:id/heartbeat': 'refused',
  'POST /api/agents/:id/work-complete': 'refused',
  'POST /api/agents/:id/stuck': 'refused',
  'POST /api/agents/:id/plan-checklist': 'refused',
  'POST /api/agents/:id/classify-completion': 'refused',
  'POST /api/hooks/turn-complete': 'refused',
  'POST /api/hooks/user-prompt-submit': 'refused',
  'POST /api/hooks/permission-event': 'refused',
  'POST /api/memory/inject': 'refused',
  'POST /api/memory/session/start': 'refused',
  'POST /api/memory/turn': 'refused',
  'POST /api/internal/agents/:id/permissions/request': 'refused',
  'POST /api/conversations/:name/control-ack': OWN_CONVERSATION,
  'POST /api/specialists/:name/auto-complete': 'refused',
  'POST /api/issues/:id/complete-planning': 'refused',
  // PAN-6944: attaching a member project; the handler also refuses an agent-fenced machine link.
  'POST /api/issues/:id/members': 'refused',
  // PAN-7807: choosing the home of a ticket.
  'POST /api/issue-homes': 'refused',
  // PAN-7138: what the operator stores for an epic.
  'POST /api/epics/:key/items': 'refused',
  'POST /api/epics/:key/items/:id/deployed': 'refused',
  'DELETE /api/epics/:key/items/:id': 'refused',
  'POST /api/epics/:key/answers': 'refused',
  'POST /api/self/cli': 'refused',
  'POST /api/self/secret-requests': 'refused',
  'POST /api/self/machine-link-requests': 'refused',
  'POST /api/self/memory/facts': 'refused',
  'POST /api/self/memory/search': 'refused',
  'POST /api/conversations/:name/pull-requests': OWN_CONVERSATION,
  'DELETE /api/conversations/:name/pull-requests': OWN_CONVERSATION,
  'POST /api/conversations/:name/pull-requests/sync': OWN_CONVERSATION,
  'POST /api/self/pull-request-watches': 'refused',
  'DELETE /api/self/pull-request-watches/:id': 'refused',
  'POST /api/self/pull-requests': 'refused',
  'POST /api/self/chat-answer-files': 'refused',
  'POST /api/self/chat-messages': 'refused',
  'POST /api/self/mcp-tools': 'refused',
  'POST /api/conversations/:name/release': OWN_CONVERSATION,
  'POST /api/conversations/:name/release/undo': OWN_CONVERSATION,
  'POST /api/conversations/:name/release/complete': OWN_CONVERSATION,
  'POST /api/conversations/:name/skills': OWN_CONVERSATION,
  'POST /api/conversations/:name/upload-image': OWN_CONVERSATION,
  'POST /api/conversations/:name/delete-image': OWN_CONVERSATION,
  'POST /api/conversation-drafts/:draftId/upload-image': 'refused',
  'POST /api/conversation-drafts/:draftId/delete-image': 'refused',
  'POST /api/conversations/:name/switch-model': OWN_CONVERSATION,
  'POST /api/conversations/:name/compact': OWN_CONVERSATION,
  'POST /api/conversations/:name/thinking-level': OWN_CONVERSATION,
  'POST /api/conversations/:name/resume': OWN_CONVERSATION,
  'POST /api/backend-restart-recovery/resume-all': 'refused',
  'POST /api/backend-restart-recovery/dismiss': 'refused',
  'POST /api/backend-restart-recovery/later': 'refused',
  'POST /api/backend-restart-recovery/stop': 'refused',
  'POST /api/network/resume-held': 'refused',
  'POST /api/plan-usage/refresh': 'refused',
  'POST /api/usage-limit-hold/resume-all': 'refused',
  'POST /api/usage-limit-hold/stop': 'refused',
  'POST /api/usage-limit-hold/:id/auto-continue': 'refused',
  'POST /api/usage-limit-hold/:id/resume': 'refused',
  'POST /api/notifications/pause': 'refused', // PAN-6264: machine-wide operator state
  'PUT /api/home-view': 'refused', // PAN-8315: the operator's choice for every page
  'POST /api/start-account': 'refused', // PAN-8316: the operator's account and default model
  'POST /api/conversations/:name/compact-and-send': OWN_CONVERSATION,
  'POST /api/conversations/:name/restart': OWN_CONVERSATION,
  'POST /api/versions/self/update': UPDATE_DOOR,
  'DELETE /api/versions/self/update': UPDATE_DOOR,
  'PUT /api/phones/self/push-key': 'refused',
  'PUT /api/phones/self/notification-preferences': 'refused',
  'DELETE /api/phones/self': 'refused',
  'DELETE /api/connectors/self': 'refused',
  'POST /api/ui/open': 'refused',
  'POST /api/orders': 'refused',
  'PATCH /api/orders/:id': 'refused',
  'POST /api/orders/:id/start': 'refused',
  'POST /api/orders/:id/items': 'refused',
  'POST /api/orders/from-epic': 'refused',
  'PATCH /api/orders/:id/items/:issue': 'refused',
  'DELETE /api/orders/:id/items/:issue': 'refused',
  'POST /api/skills/packs/preview': 'refused',
  'POST /api/skills/packs': 'refused',
  'PUT /api/skills/overrides': 'refused',
  'POST /api/browser/agent/open': 'refused',
  'POST /api/browser/agent/close': 'refused',
  'POST /api/browser/agent/release': 'refused',
  'POST /api/browser/agent/sign-in': 'refused',
  'POST /api/browser/agent/navigate': 'refused',
  'POST /api/browser/agent/snapshot': 'refused',
  'POST /api/browser/agent/screenshot': 'refused',
  'POST /api/browser/agent/act': 'refused',
  'POST /api/browser/agent/query': 'refused',
  'POST /api/browser/agent/evaluate': 'refused',
  'POST /api/browser/agent/wait': 'refused',
  'POST /api/browser/agent/dialog': 'refused',
  'POST /api/browser/agent/resize': 'refused',
  'POST /api/browser/agent/appearance': 'refused',
  // PAN-6047 WI-17: a linked machine's agent never stops this machine's dev servers.
  'POST /api/machines/dev-servers/stop': 'refused',
  // PAN-6043: the observe and environment routes, refused like the P6 agent routes.
  'POST /api/browser/agent/console': 'refused',
  'POST /api/browser/agent/network': 'refused',
  'POST /api/browser/agent/capture': 'refused',
  'POST /api/browser/agent/intercept': 'refused',
  'POST /api/browser/agent/emulate': 'refused',
  'POST /api/browser/agent/cookies': 'refused',
  'POST /api/browser/agent/storage': 'refused',
  'POST /api/browser/agent/clipboard': 'refused',
  'POST /api/browser/agent/pdf': 'refused',
  'POST /api/browser/agent/download': 'refused',
  'POST /api/browser/agent/recording': 'refused',
  // PAN-6048: restarting an extension is refused for a linked machine's agent, like every browser agent route.
  'POST /api/browser/agent/extensions/:extensionId/reload': 'refused',
  // PAN-6515 D-7: a replay writes a newer receipt; no agent replays a result, including a linked machine's.
  'POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay': 'refused',
  // PAN-7865: only the operator or an agent of the issue on this machine sends a failure back; a linked machine's agent has no issue here.
  'POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up': 'refused',
  // PAN-6519 D-12: review minutes are a person's active review; no agent records them, including a linked machine's.
  'POST /api/projects/:projectKey/delivery-metrics/review-activity': 'refused',
  // PAN-6522 D-18: only a person imports customer feedback or creates an issue from it, in the dashboard.
  'POST /api/projects/:projectKey/feedback/import': 'refused',
  'POST /api/projects/:projectKey/feedback/manual': 'refused',
  'POST /api/projects/:projectKey/feedback/sources/:sourceId/purge': 'refused',
  'POST /api/projects/:projectKey/feedback/proposals/:proposalId/split': 'refused',
  'POST /api/projects/:projectKey/feedback/proposals/:proposalId/dismiss': 'refused',
  'POST /api/projects/:projectKey/feedback/proposals/:proposalId/approve': 'refused',
  // PAN-6887: creating a tracker issue or connecting a tracker needs approve; the fence refuses both to a linked machine's agent.
  'POST /api/projects/:projectKey/issue-tracker': 'refused',
  'POST /api/projects/:projectKey/issues': 'refused',
  // PAN-7679, PAN-7684: stars, use, tags, sleep and saved filters are a person's; no agent writes them.
  'POST /api/registered-projects/personal/star': 'refused',
  'POST /api/registered-projects/personal/open': 'refused',
  'POST /api/registered-projects/personal/change': 'refused',
  'POST /api/registered-projects/personal/filters': 'refused',
  // PAN-7686: a star of a repository on GitHub is a person's too.
  'POST /api/github/organizations/star': 'refused',
  // PAN-7685: a look at a project page is a person's.
  'POST /api/registered-projects/news/seen': 'refused',
  // PAN-7680: only a person checks a project now.
  'POST /api/registered-projects/refresh': 'refused',
  // PAN-7324: only a person repairs a plan home.
  'POST /api/plan-homes/:project/repair': 'refused',
  // PAN-6985: linking a conversation to a ticket is operator only; refused even for a conversation its own machine started.
  'PATCH /api/conversations/:name/issue': 'refused',
  // PAN-7135: only a person reads; an agent's report must not clear the operator's unread mark.
  'POST /api/conversations/:name/read-state': 'refused',
  // PAN-8317: a sign-in is the operator's, also of a conversation that its machine started.
  'POST /api/conversations/:name/sign-in': 'refused',
  // PAN-8318: opening a folder puts a window on the screen.
  'POST /api/conversations/:name/files/open': 'refused',
  // PAN-8319: so does the page of a thing, and its tab is the person's.
  'POST /api/conversations/:name/result/tab': 'refused',
  'POST /api/conversations/:name/result/open': 'refused',
};

describe('every write a machine token can reach is classified for an agent actor (PAN-6231)', () => {
  const machineScopes = MACHINE_TOKEN_SCOPES('operator');
  const rows = ROUTE_SCOPES.filter((row) => row.method !== 'GET' && scopeSatisfies(machineScopes, row.scope));
  const keyOf = (row: { method: string; path: string }) => `${row.method} ${row.path}`;
  const agentOf = (access: 'operator' | 'agent-fenced', agentId: string): DashboardCredential => ({
    kind: 'machine', tokenId: 't', environmentId: 'env-laptop', scopes: MACHINE_TOKEN_SCOPES(access), actor: { agentId }, access,
  });
  /** The agent actors a link produces: an agent stamp, no stamp, and the operator stamp of an agent-fenced link. */
  const agentActors = [agentOf('operator', 'agent-pan-1'), agentOf('operator', 'unknown'), agentOf('agent-fenced', 'operator-fenced')];
  const startedBy: Record<string, string> = { mine: 'env-laptop', theirs: 'env-desk' };
  const deps = { conversationStartedBy: (name: string) => startedBy[name] ?? null };
  /** The row's path with every parameter naming `who`; an agent id names a conversation as `conv-<who>`. */
  const pathFor = (row: { path: string }, who: string) => row.path.replace(/:[^/]+/g, row.path.startsWith('/api/agents/') ? `conv-${who}` : who);

  it('has a class for each row, and no class without a row', () => {
    expect(rows.map(keyOf).filter((key) => !(key in LINK_AGENT_ROUTE_CLASS))).toEqual([]);
    expect(Object.keys(LINK_AGENT_ROUTE_CLASS).filter((key) => !rows.some((row) => keyOf(row) === key))).toEqual([]);
  });

  it('gives a reason for each allowed row', () => {
    for (const [key, kind] of Object.entries(LINK_AGENT_ROUTE_CLASS)) {
      if (kind !== 'refused') expect(kind.because.length, key).toBeGreaterThan(0);
    }
  });

  it('the fence agrees with each class for every agent actor', () => {
    for (const credential of agentActors) {
      for (const row of rows) {
        const kind = LINK_AGENT_ROUTE_CLASS[keyOf(row)];
        const label = `${keyOf(row)} as ${JSON.stringify(credential.kind === 'machine' ? credential.actor : null)}`;
        const verdict = (who: string) => linkActorFence(credential, row.method, pathFor(row, who), deps);
        if (kind === 'refused') {
          // Refused even where the name is a conversation the caller's machine started.
          expect(verdict('mine'), label).toBe('agent-fenced');
        } else if (kind?.allowed === 'handler') {
          expect(verdict('unknown-here'), label).toBeNull();
        } else {
          expect(verdict('mine'), label).toBeNull();
          expect(verdict('theirs'), label).toBe('agent-fenced');
          expect(verdict('unknown-here'), label).toBe('agent-fenced');
        }
      }
    }
  });

  it('lets an operator actor on an operator-level link through every row', () => {
    for (const row of rows) expect(linkActorFence(machine('operator'), row.method, pathFor(row, 'theirs'), deps), keyOf(row)).toBeNull();
  });
});
