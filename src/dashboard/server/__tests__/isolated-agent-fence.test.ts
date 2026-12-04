import { describe, expect, it } from 'vitest';

import {
  ISOLATED_FENCED,
  isolatedAgentFence,
  isolatedTargetAllowed,
  type FenceAgentFacts,
  type FenceConversationFacts,
  type IsolatedFenceDeps,
} from '../isolated-agent-fence.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

const agents: Record<string, FenceAgentFacts> = {
  'agent-pan-1': { issueId: 'PAN-1', parentId: null },
  'agent-pan-1-review': { issueId: 'PAN-1', parentId: null },
  'agent-pan-2': { issueId: 'PAN-2', parentId: null },
  'agent-pan-1-worker-7': { issueId: 'PAN-1', parentId: 'conv-lead' },
  'agent-pan-1-worker-8': { issueId: 'PAN-1', parentId: 'agent-pan-1' },
};
const conversations: Record<string, FenceConversationFacts> = {
  flywheel: { name: 'flywheel', tmuxSession: 'conv-flywheel', issueId: null, parentName: null },
  lead: { name: 'lead', tmuxSession: 'conv-lead', issueId: 'PAN-1', parentName: null },
  'pan-1-chat': { name: 'pan-1-chat', tmuxSession: 'conv-pan-1-chat', issueId: 'PAN-1', parentName: null },
  'lane-a': { name: 'lane-a', tmuxSession: 'conv-lane-a', issueId: null, parentName: 'lead' },
  'lane-b': { name: 'lane-b', tmuxSession: 'conv-lane-b', issueId: null, parentName: 'lead' },
};

function deps(enabled = true): IsolatedFenceDeps {
  return {
    agent: (id) => agents[id] ?? null,
    conversation: (name) => conversations[name] ?? null,
    isolationEnabled: () => enabled,
  };
}

function token(agentId: string, agentKind: 'agent' | 'conversation', role?: string): DashboardCredential {
  return { kind: 'token', tokenId: 't1', scopes: ['read:state', 'tell', 'operate'], agentId, agentKind, ...(role ? { role } : {}) };
}

const work = token('agent-pan-1', 'agent', 'work');

describe('isolatedAgentFence (PAN-5754)', () => {
  it('refuses an isolated token on the terminal socket', () => {
    expect(isolatedAgentFence(work, 'GET', '/ws/terminal', deps())).toBe(ISOLATED_FENCED);
  });

  it('refuses every route that starts an unisolated conversation', () => {
    for (const path of ['/api/conversations', '/api/fleet/conversations', '/api/machines/work/conversations']) {
      expect(isolatedAgentFence(work, 'POST', path, deps()), path).toBe(ISOLATED_FENCED);
    }
  });

  it('refuses operator-wide writes and allows reads', () => {
    for (const [method, path] of [
      ['POST', '/api/orders'], ['PATCH', '/api/orders/o1'], ['POST', '/api/orders/o1/start'],
      ['PUT', '/api/skills/overrides'], ['POST', '/api/skills/packs'], ['POST', '/api/versions/self/update'],
      ['POST', '/api/usage-limit-hold/resume-all'], ['POST', '/api/ui/open'],
    ] as const) {
      expect(isolatedAgentFence(work, method, path, deps()), `${method} ${path}`).toBe(ISOLATED_FENCED);
    }
    expect(isolatedAgentFence(work, 'GET', '/api/orders', deps())).toBeNull();
    expect(isolatedAgentFence(work, 'GET', '/api/conversations/flywheel', deps())).toBeNull();
  });

  it('refuses a message to, or a write on, a conversation that is not an allowed target', () => {
    expect(isolatedAgentFence(work, 'POST', '/api/conversations/flywheel/message', deps())).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(work, 'POST', '/api/conversations/pan-1-chat/scheduled-messages', deps())).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(work, 'POST', '/api/conversations/@laptop/lead/message', deps())).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(work, 'POST', '/api/agents/agent-pan-2/message', deps())).toBe(ISOLATED_FENCED);
  });

  it('lets an isolated agent message its own issue\'s agents and the workers it started', () => {
    expect(isolatedAgentFence(work, 'POST', '/api/agents/agent-pan-1-review/tell', deps())).toBeNull();
    expect(isolatedAgentFence(work, 'POST', '/api/agents/agent-pan-1-worker-8/message', deps())).toBeNull();
  });

  it('leaves unisolated tokens, other credentials and a disabled isolation switch alone', () => {
    expect(isolatedAgentFence(token('flywheel', 'conversation', 'flywheel'), 'GET', '/ws/terminal', deps())).toBeNull();
    expect(isolatedAgentFence(token('chat', 'conversation', 'conversation'), 'POST', '/api/conversations', deps())).toBeNull();
    expect(isolatedAgentFence({ kind: 'internal-token' }, 'POST', '/api/conversations', deps())).toBeNull();
    expect(isolatedAgentFence(work, 'POST', '/api/conversations', deps(false))).toBeNull();
  });

  it('treats an agent token with no role as isolated', () => {
    expect(isolatedAgentFence(token('agent-pan-1', 'agent'), 'GET', '/ws/terminal', deps())).toBe(ISOLATED_FENCED);
  });
});

describe('isolatedTargetAllowed (PAN-5754)', () => {
  const me = { agentId: 'agent-pan-1', agentKind: 'agent' as const };

  it('allows the caller\'s own issue agents, its parent and its children, by any name pan tell accepts', () => {
    expect(isolatedTargetAllowed(me, 'PAN-1', deps())).toBe(true);
    expect(isolatedTargetAllowed(me, 'agent-pan-1-review', deps())).toBe(true);
    expect(isolatedTargetAllowed(me, 'agent-pan-1-worker-8', deps())).toBe(true);
    expect(isolatedTargetAllowed({ agentId: 'agent-pan-1-worker-7', agentKind: 'agent' }, 'conv-lead', deps())).toBe(true);
    expect(isolatedTargetAllowed({ agentId: 'agent-pan-1-worker-7', agentKind: 'agent' }, 'lead', deps())).toBe(true);
  });

  it('refuses the Flywheel, an operator conversation on the same issue, another issue and remote targets', () => {
    for (const target of ['conv-flywheel', 'flywheel', 'pan-1-chat', 'PAN-2', 'agent-pan-2', '@laptop/lead', 'no-such-agent']) {
      expect(isolatedTargetAllowed(me, target, deps()), target).toBe(false);
    }
  });

  it('lets a lane reach the conversation that launched it, but not its sibling lanes', () => {
    const lane = { agentId: 'lane-a', agentKind: 'conversation' as const };
    expect(isolatedTargetAllowed(lane, 'lead', deps())).toBe(true);
    expect(isolatedTargetAllowed(lane, 'lane-a', deps())).toBe(true);
    expect(isolatedTargetAllowed(lane, 'lane-b', deps())).toBe(false);
    expect(isolatedTargetAllowed(lane, 'flywheel', deps())).toBe(false);
  });
});
