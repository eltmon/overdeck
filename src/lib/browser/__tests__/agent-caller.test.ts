import { describe, expect, it } from 'vitest';

import { callerReaches, insideUploadRoots, resolveBrowserCaller, type BrowserCallerDeps } from '../agent-caller.js';

// PAN-6042 D-3/D-4/D-10/D-15: the browser caller comes from the credential, never from the request body.

const deps: BrowserCallerDeps = {
  agentState: (id) => (id === 'agent-pan-7' ? { issueId: 'PAN-7', role: 'work', workspace: '/w/feature-pan-7' } : id === 'agent-loose' ? { issueId: '', role: 'work', workspace: '' } : null),
  conversation: (name) =>
    name === 'browser-chat' ? { name, title: 'Browser chat', issueId: 'PAN-9', projectKey: null, cwd: '/home/me/proj' } : null,
  projectForIssue: (issueId) => (issueId.startsWith('PAN-') ? 'overdeck' : null),
  overdeckTmpDir: () => '/home/me/.overdeck/tmp',
};

const resolve = (credential: Parameters<typeof resolveBrowserCaller>[0]['credential'], agentHeader?: string, trustedLocal = false) =>
  resolveBrowserCaller({ credential, agentHeader, trustedLocal }, deps);

describe('resolveBrowserCaller', () => {
  it('maps each credential kind per D-3', async () => {
    await expect(resolve({ kind: 'token' })).resolves.toMatchObject({ refused: 'browser_agent_only' });
    await expect(resolve({ kind: 'device' })).resolves.toMatchObject({ refused: 'browser_agent_only' });
    await expect(resolve({ kind: 'phone' })).resolves.toMatchObject({ refused: 'browser_agent_only' });
    await expect(resolve({ kind: 'token', agentId: 'agent-pan-7', agentKind: 'agent' })).resolves.toEqual({
      kind: 'agent',
      agentId: 'agent-pan-7',
      agentKind: 'agent',
      label: 'PAN-7 · work',
      scopes: [{ kind: 'issue', issueId: 'PAN-7' }],
      projectKey: 'overdeck',
      uploadRoots: ['/w/feature-pan-7', '/home/me/.overdeck/tmp'],
    });
    await expect(resolve({ kind: 'internal-token' }, 'agent-pan-7')).resolves.toMatchObject({ kind: 'agent', agentId: 'agent-pan-7' });
    await expect(resolve({ kind: 'root-session' })).resolves.toEqual({ kind: 'operator', label: 'Operator' });
    await expect(resolve(null, 'agent-pan-7', true)).resolves.toEqual({ kind: 'operator', label: 'Operator' });
    await expect(resolve(null, undefined, false)).resolves.toMatchObject({ refused: 'browser_agent_only' });
  });

  it('resolves a conversation by token or header, with its issue in scope', async () => {
    const byToken = await resolve({ kind: 'token', agentId: 'browser-chat', agentKind: 'conversation' });
    expect(byToken).toEqual({
      kind: 'agent',
      agentId: 'browser-chat',
      agentKind: 'conversation',
      label: 'Browser chat',
      scopes: [{ kind: 'conversation', name: 'browser-chat' }, { kind: 'issue', issueId: 'PAN-9' }],
      projectKey: 'overdeck',
      uploadRoots: ['/home/me/proj', '/home/me/.overdeck/tmp'],
    });
    await expect(resolve({ kind: 'internal-token' }, 'conv-browser-chat')).resolves.toMatchObject({ agentKind: 'conversation' });
  });

  it('refuses an agent without an issue and an unknown header name', async () => {
    await expect(resolve({ kind: 'token', agentId: 'agent-loose', agentKind: 'agent' })).resolves.toMatchObject({ refused: 'browser_no_scope' });
    await expect(resolve({ kind: 'internal-token' }, 'agent-ghost')).resolves.toMatchObject({ refused: 'browser_no_scope' });
  });
});

describe('callerReaches', () => {
  it('reaches only in-scope owners, never floating tabs; the operator reaches all', async () => {
    const agent = await resolve({ kind: 'token', agentId: 'agent-pan-7', agentKind: 'agent' });
    if ('refused' in agent) throw new Error('unexpected refusal');
    expect(callerReaches(agent, { kind: 'issue', issueId: 'pan-7' })).toBe(true);
    expect(callerReaches(agent, { kind: 'issue', issueId: 'PAN-8' })).toBe(false);
    expect(callerReaches(agent, { kind: 'floating' })).toBe(false);
    expect(callerReaches({ kind: 'operator', label: 'Operator' }, { kind: 'floating' })).toBe(true);
  });

  it('a bridged caller reaches only tabs that browse through its own machine (PAN-6047 D-25)', () => {
    const bridged = {
      kind: 'agent', agentId: 'remote:env-fly-:conv-abc', agentKind: 'conversation', label: 'Fix login on fly-abc',
      scopes: [{ kind: 'issue', issueId: 'PAN-7' }], projectKey: null, uploadRoots: [],
      requiredHost: { kind: 'linked', environmentId: 'env-fly-abc', label: 'fly-abc' },
    } as const;
    const owner = { kind: 'issue', issueId: 'PAN-7' } as const;
    expect(callerReaches(bridged, owner, { executionHost: { kind: 'linked', environmentId: 'env-fly-abc' } })).toBe(true);
    expect(callerReaches(bridged, owner, { executionHost: { kind: 'local' } })).toBe(false);
    expect(callerReaches(bridged, owner, { executionHost: { kind: 'linked', environmentId: 'env-other' } })).toBe(false);
    expect(callerReaches(bridged, owner, {})).toBe(false);
  });

  it('checks upload paths against the caller roots', async () => {
    const agent = await resolve({ kind: 'token', agentId: 'agent-pan-7', agentKind: 'agent' });
    if ('refused' in agent) throw new Error('unexpected refusal');
    expect(insideUploadRoots(agent, '/w/feature-pan-7/a.png', agent.uploadRoots)).toBe(true);
    expect(insideUploadRoots(agent, '/w/feature-pan-70/a.png', agent.uploadRoots)).toBe(false);
    expect(insideUploadRoots(agent, '/etc/passwd', agent.uploadRoots)).toBe(false);
    expect(insideUploadRoots({ kind: 'operator', label: 'Operator' }, '/etc/passwd', [])).toBe(true);
  });
});
