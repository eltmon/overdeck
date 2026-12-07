import { describe, expect, it, vi } from 'vitest';

import type { BridgeCallerInfo } from '../bridge-protocol.js';
import { bridgedCaller, bridgeRoutingRefusal, type BridgedCallerDeps } from '../bridged-caller.js';

// PAN-6047 WI-20 (§5.9 "On home", D-19, D-25): the bridged caller comes from home's records.

const ENV = 'env-fly-abc-123';
const info = (conversation: string | null, label = 'Fix login'): BridgeCallerInfo => ({ agentId: 'conv-abc', conversation, issueId: 'PAN-999', label });

const deps = (overrides: Partial<BridgedCallerDeps> = {}): BridgedCallerDeps => ({
  linkedConversation: (environmentId, name) =>
    environmentId === ENV && name === 'abc' ? { title: 'Fix login', issueId: null, projectKey: 'acme', releasedTo: null } : null,
  remoteAgents: () => [{ issueId: 'PAN-1', linked: true, environmentId: ENV, conversationName: 'abc' }],
  projectForIssue: () => 'acme',
  ...overrides,
});

describe('bridgedCaller', () => {
  it('scopes a cached unreleased linked conversation as @<env>/<name> plus the issue of its remote agent state', () => {
    const caller = bridgedCaller(ENV, 'fly-abc', info('abc'), '/stage', deps());
    expect(caller).toMatchObject({
      kind: 'agent',
      agentId: 'remote:env-fly-:conv-abc',
      agentKind: 'conversation',
      label: 'Fix login on fly-abc',
      scopes: [{ kind: 'conversation', name: `@${ENV}/abc` }, { kind: 'issue', issueId: 'PAN-1' }],
      projectKey: 'acme',
      uploadRoots: ['/stage'],
      requiredHost: { kind: 'linked', environmentId: ENV, label: 'fly-abc' },
    });
  });

  it("never takes the linked machine's issue claim; the cached row's issue is used without a remote agent", () => {
    const caller = bridgedCaller(ENV, 'fly-abc', info('abc'), '/stage', deps({
      remoteAgents: () => [],
      linkedConversation: () => ({ title: null, issueId: 'pan-2', projectKey: null, releasedTo: null }),
    }));
    expect('scopes' in caller && caller.scopes).toEqual([{ kind: 'conversation', name: `@${ENV}/abc` }, { kind: 'issue', issueId: 'PAN-2' }]);
  });

  it('refuses a conversation home does not know, or one released elsewhere, with browser_no_scope', () => {
    expect(bridgedCaller(ENV, 'fly-abc', info('unknown'), '/stage', deps())).toEqual({
      refused: 'browser_no_scope',
      message: 'Fix login asked for a conversation this machine does not know.',
    });
    const released = deps({ remoteAgents: () => [], linkedConversation: () => ({ title: null, issueId: 'PAN-2', projectKey: null, releasedTo: 'env-home' }) });
    expect(bridgedCaller(ENV, 'fly-abc', info('abc'), '/stage', released)).toMatchObject({ refused: 'browser_no_scope' });
    expect(bridgedCaller(ENV, 'fly-abc', info(null), '/stage', deps())).toMatchObject({ refused: 'browser_no_scope' });
  });

  it('reads the remote agents again without the cache when the conversation is missing from them', () => {
    const remoteAgents = vi.fn((options?: { fresh?: boolean }) =>
      options?.fresh ? [{ issueId: 'PAN-3', linked: true as const, environmentId: ENV, conversationName: 'abc' }] : [],
    );
    const caller = bridgedCaller(ENV, 'fly-abc', info('abc'), '/stage', deps({ remoteAgents }));
    expect('scopes' in caller && caller.scopes).toContainEqual({ kind: 'issue', issueId: 'PAN-3' });
    expect(remoteAgents).toHaveBeenCalledWith({ fresh: true });
  });

  it('cuts the remote label to 60 characters', () => {
    const caller = bridgedCaller(ENV, 'fly-abc', info('abc', 'x'.repeat(80)), '/stage', deps());
    expect('label' in caller && caller.label).toBe(`${'x'.repeat(60)} on fly-abc`);
  });
});

describe('bridgeRoutingRefusal', () => {
  it('refuses every call when home browses the machine locally', () => {
    expect(bridgeRoutingRefusal(ENV, 'fly-abc', { linkedRouting: 'linked', linkedRoutingExceptions: [] })).toBeNull();
    expect(bridgeRoutingRefusal(ENV, 'fly-abc', { linkedRouting: 'local', linkedRoutingExceptions: [] })).toMatchObject({
      status: 403,
      body: { error: 'browser_bridge_routing_local' },
    });
    expect(bridgeRoutingRefusal(ENV, 'fly-abc', { linkedRouting: 'linked', linkedRoutingExceptions: [ENV] })?.status).toBe(403);
  });
});
