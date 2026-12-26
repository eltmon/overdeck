/**
 * PAN-6287 WI-3: for an agent token, the memory hook subject (identity + trusted transcript
 * path) comes from the token's own agent state or conversation row — never the request body.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import type { WorkspaceRow } from '../../../../lib/workspaces/types.js';

const mocks = vi.hoisted(() => ({
  getWorkspaceById: vi.fn(),
  resolveWorkspaceForCwd: vi.fn(),
}));

vi.mock('../../../../lib/workspaces/resolver.js', async () => {
  const actual = await vi.importActual('../../../../lib/workspaces/resolver.js');
  return { ...(actual as object), getWorkspaceById: mocks.getWorkspaceById, resolveWorkspaceForCwd: mocks.resolveWorkspaceForCwd };
});

const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-6287-subject-'));
process.env.OVERDECK_HOME = home;
const INTERNAL = 'c3'.repeat(32);

const { createAccessToken, _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { sessionFilePath } = await import('../../../../lib/runtimes/storage/claude-code.js');
const { memoryHookSubject, memoryHookSubjectForToken } = await import('../memory-hook-subject.js');

function request(headers: Record<string, string> = {}) {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/memory/inject', { method: 'POST', headers }));
}

async function agentToken(agentId: string, agentKind: 'agent' | 'conversation' = 'agent') {
  const { token } = await createAccessToken({ name: `agent:work:${agentId}`, kind: 'token', scopes: ['tell'], agentId, agentKind, role: 'work' });
  return { authorization: `Bearer ${token}` };
}

function conversation(overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    id: 1,
    name: 'lane-c1',
    tmuxSession: 'lane-c1',
    status: 'active',
    cwd: '/w/proj2/lane-c1',
    issueId: null,
    createdAt: '2026-11-15T00:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    claudeSessionId: null,
    title: null,
    titleSource: null,
    titleSeed: null,
    totalCost: 0,
    totalTokens: 0,
    archivedAt: null,
    model: null,
    effort: null,
    forkStatus: null,
    forkError: null,
    harness: 'codex',
    deliveryMethod: null,
    spawnError: null,
    handoffDocPath: null,
    handoffTargetConvId: null,
    forkFallbackReason: null,
    clearedToConvId: null,
    forkRequest: null,
    forkRetryCount: 0,
    workspaceId: 'ws-lane-c1',
    projectKey: null,
    bareContext: false,
    ...overrides,
  } as LegacyConversation;
}

function workspace(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: 'ws-lane-c1',
    projectId: 'proj2',
    kind: 'main',
    origin: 'operator',
    name: 'lane-c1',
    path: '/w/proj2/lane-c1',
    branchName: null,
    parentBranch: null,
    parentBranchGuessed: false,
    isGitRepository: true,
    issueId: null,
    layoutConfig: null,
    runCommand: null,
    ...overrides,
  } as WorkspaceRow;
}

beforeEach(() => {
  writeFileSync(join(home, 'internal-token'), INTERNAL, { mode: 0o600 });
  _resetInternalTokenCacheForTests();
  _resetAccessTokensForTests();
  mocks.getWorkspaceById.mockReset().mockReturnValue(workspace());
  mocks.resolveWorkspaceForCwd.mockReset().mockReturnValue(null);
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
});

afterAll(() => {
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('memoryHookSubjectForToken (PAN-6287 WI-3)', () => {
  it("builds the subject from the agent token's own state", () => {
    const state = {
      id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/w/proj1/workspaces/feature-pan-1',
      role: 'work' as const, harness: 'claude-code' as const, model: 'claude', status: 'running' as const, startedAt: '2026-12-21T00:00:00Z',
    };
    const deps = { getAgentState: (id: string) => (id === 'agent-pan-1' ? state : null), getConversationByName: () => null };
    const subject = memoryHookSubjectForToken({ agentId: 'agent-pan-1', agentKind: 'agent' }, 's1', deps);
    expect(subject.identity).toEqual({
      projectId: 'proj1', workspaceId: 'feature-pan-1', issueId: 'PAN-1', runId: 'agent-pan-1',
      sessionId: 's1', agentRole: 'work', agentHarness: 'claude-code',
    });
    expect(subject.transcriptPath).toBe(sessionFilePath('/w/proj1/workspaces/feature-pan-1', 's1'));
  });

  it('builds the subject from a conversation token, ignoring a foreign conversation name', () => {
    const deps = { getAgentState: () => null, getConversationByName: (name: string) => (name === 'lane-c1' ? conversation() : null) };
    const subject = memoryHookSubjectForToken({ agentId: 'lane-c1', agentKind: 'conversation' }, 's2', deps);
    expect(subject.identity).toMatchObject({ workspaceId: 'ws-lane-c1', runId: 'lane-c1', agentRole: 'conversation', agentHarness: 'codex' });
    expect(subject.transcriptPath).toBe(sessionFilePath('/w/proj2/lane-c1', 's2'));
  });

  it('resolves both fields to null when there is no agent state or conversation row', () => {
    const deps = { getAgentState: () => null, getConversationByName: () => null };
    expect(memoryHookSubjectForToken({ agentId: 'agent-pan-9', agentKind: 'agent' }, 's3', deps)).toEqual({ identity: null, transcriptPath: null });
  });
});

describe('memoryHookSubject (PAN-6287 WI-3)', () => {
  it('is undefined for the internal token', async () => {
    const subject = memoryHookSubject(request({ 'x-overdeck-internal-token': INTERNAL }), { session_id: 's1' });
    expect(subject).toBeUndefined();
  });

  it("comes from the agent token's own state regardless of a foreign body agentId", async () => {
    const headers = await agentToken('agent-pan-1');
    const deps = {
      getAgentState: (id: string) => (id === 'agent-pan-1'
        ? { id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/w/proj1/workspaces/feature-pan-1', role: 'work' as const, harness: 'claude-code' as const, model: 'claude', status: 'running' as const, startedAt: '2026-12-21T00:00:00Z' }
        : null),
      getConversationByName: () => null,
    };
    const subject = memoryHookSubject(request(headers), { session_id: 's1', agent_id: 'agent-pan-2' }, deps);
    expect(subject?.identity).toMatchObject({ workspaceId: 'feature-pan-1', runId: 'agent-pan-1' });
  });
});
