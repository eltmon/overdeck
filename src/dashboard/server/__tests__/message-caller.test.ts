/** PAN-6286: the sender a message route speaks as, for every kind of credential. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isOperatorConversation, promptAuthorityRefusal, senderFromEnv, tokensFromLaunchMetadata } from '../../../lib/terminal-backends/prompt-guard.js';
import type { PaneTokens } from '../../../lib/terminal-backends/types.js';
import { messageCallerFromCredential, type MessageCaller } from '../message-caller.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { selfCallerFromCredential, type SelfCallerDeps } from '../self-caller.js';
import { selfJobEnv } from '../services/self-jobs.js';

/** PAN-7886: what the owner said of each peer. */
const owners = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../lib/overdeck/peer-owner-records.js', () => ({ getPeerOwner: (peer: string) => (owners.has(peer) ? { owner: owners.get(peer) } : null) }));

const agents: Record<string, { issueId: string; role: string }> = {
  'agent-pan-1': { issueId: 'PAN-1', role: 'work' },
  'agent-pan-1-review': { issueId: 'PAN-1', role: 'review' },
  'agent-pan-1-test': { issueId: 'PAN-1', role: 'test' },
  'agent-pan-2': { issueId: 'PAN-2', role: 'work' },
};
const conversations: Record<string, { issueId: string | null; tmuxSession: string }> = {
  'conv-flywheel': { issueId: null, tmuxSession: 'conv-flywheel' },
  lead: { issueId: 'PAN-1', tmuxSession: 'conv-lead' },
  other: { issueId: 'PAN-1', tmuxSession: 'conv-other' },
};
const deps = {
  getAgentState: (id: string) => (agents[id] ? { id, workspace: '/w', ...agents[id] } : null),
  getConversationByName: (name: string) => (conversations[name] ? { name, cwd: '/w', ...conversations[name] } : null),
} as unknown as SelfCallerDeps;

const WORKER: Partial<PaneTokens> = { issue: 'PAN-1', role: 'worker', harness: 'claude-code', model: 'm', parent: 'conv-lead' };
const WORK: Partial<PaneTokens> = { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' };

const scoped = { tokenId: 't1', scopes: ['tell' as const] };
const token = (agentId: string, agentKind: 'agent' | 'conversation', role: string): DashboardCredential => ({ kind: 'token', ...scoped, agentId, agentKind, role });

function callerOf(credential: DashboardCredential | null): MessageCaller {
  const result = messageCallerFromCredential(credential, deps);
  if (!result.ok) throw new Error(result.body.error);
  return result.caller;
}

let operatorId: string;
beforeEach(() => { owners.clear(); });
beforeEach(() => { operatorId = senderFromEnv({}).id; });

describe('messageCallerFromCredential', () => {
  it.each<[string, DashboardCredential | null, boolean]>([
    ['a trusted local caller', null, true],
    ['the internal token', { kind: 'internal-token' }, true],
    ['the dashboard session', { kind: 'root-session' }, true],
    ['a paired device', { kind: 'device', deviceId: 'd', scopes: ['tell'] }, true],
    ['a paired phone', { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['tell'] }, true],
    ['an admin token', { kind: 'token', tokenId: 't', scopes: ['admin'] }, false],
    ['the operator on a linked machine', { kind: 'machine', tokenId: 't', environmentId: 'e', scopes: ['tell'], actor: 'operator', access: 'operate' as never }, false],
  ])('%s is the operator, who may write to any pane', (_name, credential, closesDecision) => {
    const caller = callerOf(credential);
    expect(caller).toEqual({ sender: { id: operatorId }, closesDecision });
    expect(promptAuthorityRefusal(WORKER, caller.sender)).toBeNull();
  });

  it.each<[string, DashboardCredential, string]>([
    ['a scoped token', { kind: 'token', ...scoped }, 'token:t1'],
    ['an OAuth client', { kind: 'token', ...scoped, oauthClientId: 'client' }, 'oauth:client'],
    ['a connector', { kind: 'connector', ...scoped, clientId: 'client', connectorKey: 'k' }, 'connector:client'],
    ['a teammate', { kind: 'member', tokenId: 't', userId: 'u', orgId: 'o', login: 'mate', scopes: [] }, 'member:mate'],
    ['an agent on a linked machine', { kind: 'machine', ...scoped, environmentId: 'env', actor: { agentId: 'agent-pan-1' }, access: 'operate' as never }, 'machine:env/agent-pan-1'],
  ])('%s has its own id: it still reaches a work agent or a conversation, never a worker pane or a decision', (_name, credential, id) => {
    const caller = callerOf(credential);
    expect(caller).toEqual({ sender: { id }, closesDecision: false });
    expect(isOperatorConversation(caller.sender)).toBe(false);
    expect(promptAuthorityRefusal(WORK, caller.sender)).toBeNull();
    expect(promptAuthorityRefusal({}, caller.sender)).toBeNull();
    expect(promptAuthorityRefusal(WORKER, caller.sender)).toContain('may not prompt a worker pane');
  });

  it.each<[string, DashboardCredential, string]>([
    ['an admin token', { kind: 'token', tokenId: 't', scopes: ['admin'] }, 'token:t'],
    ['the operator on a linked machine', { kind: 'machine', tokenId: 't', environmentId: 'e', scopes: ['tell'], actor: 'operator', access: 'operate' as never }, 'machine:e'],
  ])('PAN-7886: %s is the operator only while nobody said that it is somebody else\'s', (_name, credential, peer) => {
    owners.set(peer, 'mine');
    expect(callerOf(credential).sender).toEqual({ id: operatorId });
    owners.set(peer, 'other');
    expect(callerOf(credential)).toEqual({ sender: { id: peer }, closesDecision: false });
    expect(promptAuthorityRefusal(WORKER, callerOf(credential).sender)).toContain('may not prompt a worker pane');
  });

  it('refuses a token whose agent or conversation is gone instead of using the operator', () => {
    for (const credential of [token('agent-pan-9', 'agent', 'work'), token('gone', 'conversation', 'conversation')]) {
      expect(messageCallerFromCredential(credential, deps)).toEqual({ ok: false, status: 404, body: expect.objectContaining({ code: 'agent-gone' }) });
    }
  });

  it.each<[string, DashboardCredential, boolean]>([
    ['the issue\'s work agent', token('agent-pan-1', 'agent', 'work'), true],
    ['the Flywheel conversation', token('conv-flywheel', 'conversation', 'flywheel'), true],
    ['the worker\'s parent conversation', token('lead', 'conversation', 'conversation'), true],
    ['a review agent of the issue', token('agent-pan-1-review', 'agent', 'review'), false],
    ['a test agent of the issue', token('agent-pan-1-test', 'agent', 'test'), false],
    ['another issue\'s work agent', token('agent-pan-2', 'agent', 'work'), false],
    ['an issue-linked conversation that is not the parent', token('other', 'conversation', 'conversation'), false],
  ])('%s gets the answer a forwarded pan tell gets for a worker pane', (_name, credential, allowed) => {
    const { sender, closesDecision } = callerOf(credential);
    expect(closesDecision).toBe(false);
    expect(promptAuthorityRefusal(WORKER, sender) === null).toBe(allowed);
    expect(promptAuthorityRefusal(WORK, sender)).toBeNull();

    const self = selfCallerFromCredential(credential, deps);
    if (!self.ok) throw new Error('no caller');
    expect(sender).toEqual(senderFromEnv(selfJobEnv(self.caller, {}), (id) => tokensFromLaunchMetadata(deps.getAgentState(id))));
  });
});
