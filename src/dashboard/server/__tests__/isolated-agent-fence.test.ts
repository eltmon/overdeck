import { describe, expect, it } from 'vitest';

import { ROUTE_SCOPES } from '../route-scopes.js';
import {
  ISOLATED_FENCED,
  isolatedAgentFence,
  isolatedLaunchRefusal,
  isolatedTargetAllowed,
  isolatedTargetFor,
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
      ['POST', '/api/usage-limit-hold/conv-x/auto-continue'], ['POST', '/api/usage-limit-hold/agent-pan-1/resume'],
    ] as const) {
      expect(isolatedAgentFence(work, method, path, deps()), `${method} ${path}`).toBe(ISOLATED_FENCED);
    }
    expect(isolatedAgentFence(work, 'GET', '/api/orders', deps())).toBeNull();
    expect(isolatedAgentFence(work, 'GET', '/api/usage-limit-hold', deps())).toBeNull();
  });

  it('fences a read of another conversation by any spelling the handlers resolve (PAN-6231)', () => {
    const uuid = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9'; // a Claude session id the messages route would resolve
    for (const path of [
      '/api/conversations/flywheel',               // stored name, metadata
      '/api/conversations/flywheel/messages',      // stored name, transcript
      '/api/conversations/flywheel/about',
      '/api/conversations/flywheel/tool-body/t1',
      '/api/conversations/pan-1-chat/messages',    // an operator conversation on the same issue
      '/api/conversations/conv-flywheel/messages', // the pane name
      '/api/conversations/42/messages',            // a numeric row id
      `/api/conversations/${uuid}/messages`,       // a Claude session id (resolves even when unregistered)
      '/api/conversations/no-such/messages',       // an unknown name
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBe(ISOLATED_FENCED);
    }
    expect(isolatedAgentFence(work, 'HEAD', '/api/conversations/flywheel/messages', deps())).toBe(ISOLATED_FENCED);
  });

  it('fences the cross-conversation read feeds and a foreign agent transcript (PAN-6231)', () => {
    for (const path of [
      '/api/conversations/pending-input', '/api/palette/search', '/api/fleet/search',
      '/api/machines/conversations', '/api/machines/needs-you', '/api/fleet/needs-you',
      '/api/needs-you', '/api/push/history', '/api/agent-requests',
      '/api/agents/agent-pan-2/conversation', '/api/agents/agent-pan-2/conversation/tool-body/t1',
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBe(ISOLATED_FENCED);
    }
  });

  it('still allows the conversation list and the caller\'s own targets (PAN-6231)', () => {
    const worker7 = token('agent-pan-1-worker-7', 'agent', 'worker'); // parent is the `lead` conversation
    expect(isolatedAgentFence(work, 'GET', '/api/conversations', deps())).toBeNull();           // the list
    expect(isolatedAgentFence(worker7, 'GET', '/api/conversations/lead/messages', deps())).toBeNull();
    expect(isolatedAgentFence(worker7, 'GET', '/api/conversations/conv-lead/messages', deps())).toBeNull();
    // An agent may read its own issue's agent transcripts.
    expect(isolatedAgentFence(work, 'GET', '/api/agents/agent-pan-1-review/conversation', deps())).toBeNull();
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

  it('names the approved target canonically, whatever spelling the caller used', () => {
    expect(isolatedTargetFor(me, 'PAN-1', deps())).toBe('agent-pan-1');
    expect(isolatedTargetFor({ agentId: 'agent-pan-1-worker-7', agentKind: 'agent' }, 'lead', deps())).toBe('conv-lead');
    expect(isolatedTargetFor({ agentId: 'agent-pan-1-worker-7', agentKind: 'agent' }, 'conv-lead', deps())).toBe('conv-lead');
    expect(isolatedTargetFor(me, 'flywheel', deps())).toBeNull();
  });
});

describe('isolatedLaunchRefusal (PAN-5754)', () => {
  const launchDeps = (enabled = true) => ({ harnessForModel: (model: string) => (model.startsWith('gpt') ? 'codex' : 'claude-code'), isolationEnabled: () => enabled });

  it('refuses a machine, a placement, a directory, or a harness without an OS sandbox', () => {
    expect(isolatedLaunchRefusal(work, { machine: 'laptop' }, undefined, launchDeps())?.code).toBe('isolated-launch');
    expect(isolatedLaunchRefusal(work, { needs: ['gpu'] }, undefined, launchDeps())?.code).toBe('isolated-launch');
    expect(isolatedLaunchRefusal(work, { at: '/home/op/Projects/x' }, ['machine', 'needs', 'at', 'project'], launchDeps())?.code).toBe('isolated-launch');
    expect(isolatedLaunchRefusal(work, { harness: 'pi' }, undefined, launchDeps())?.error).toContain('pi');
    expect(isolatedLaunchRefusal(work, { model: 'gpt-5.5' }, undefined, launchDeps())?.error).toContain('codex');
  });

  it('allows a sandboxed harness or model, and leaves unisolated callers alone', () => {
    expect(isolatedLaunchRefusal(work, { harness: 'claude-code', effort: 'high' }, undefined, launchDeps())).toBeNull();
    expect(isolatedLaunchRefusal(work, { model: 'opus' }, undefined, launchDeps())).toBeNull();
    expect(isolatedLaunchRefusal(token('chat', 'conversation', 'conversation'), { machine: 'laptop', harness: 'pi' }, undefined, launchDeps())).toBeNull();
    expect(isolatedLaunchRefusal(work, { machine: 'laptop' }, undefined, launchDeps(false))).toBeNull();
  });
});

/**
 * Every non-GET route an agent token's scopes reach, and how an isolated token is held to its own
 * sessions there. A new operate or tell row fails this test until it is classified:
 * - fenced: the fence refuses it outright;
 * - target: the fence refuses it unless the named session is an allowed target;
 * - handler: the route acts only for the token's own agent, judged in its handler (self routes,
 *   hooks, PR links), or for another credential kind (phones).
 */
const ISOLATED_ROUTE_CLASS: Record<string, 'fenced' | 'target' | 'handler'> = {
  'POST /api/agents/:id/message': 'target',
  'POST /api/agents/:id/tell': 'target',
  'POST /api/agents/:id/send-now': 'target',
  'POST /api/conversations/:name/message': 'target',
  'POST /api/conversations/:name/message/cancel': 'target',
  'POST /api/conversations/:name/rewind': 'target',
  'POST /api/conversations/:name/send-now': 'target',
  'POST /api/conversations/:name/kickoff': 'target',
  'POST /api/conversations/:name/scheduled-messages': 'target',
  'PATCH /api/conversations/:name/scheduled-messages/:id': 'target',
  'DELETE /api/conversations/:name/scheduled-messages/:id': 'target',
  'POST /api/conversations/:name/schedules': 'target',
  'PATCH /api/conversations/:name/schedules/:id': 'target',
  'DELETE /api/conversations/:name/schedules/:id': 'target',
  'POST /api/conversations/:name/stop': 'target',
  'POST /api/conversations/:name/abort': 'target',
  'POST /api/conversations/:name/archive': 'target',
  'POST /api/conversations/:name/unarchive': 'target',
  'POST /api/conversations/:name/control-ack': 'target',
  'POST /api/conversations/:name/pull-requests': 'target',
  'DELETE /api/conversations/:name/pull-requests': 'target',
  'POST /api/conversations/:name/pull-requests/sync': 'target',
  'POST /api/conversations/:name/release': 'target',
  'POST /api/conversations/:name/release/undo': 'target',
  'POST /api/conversations/:name/release/complete': 'target',
  'POST /api/conversations/:name/skills': 'target',
  'POST /api/conversations/:name/upload-image': 'target',
  'POST /api/conversations/:name/delete-image': 'target',
  'POST /api/conversation-drafts/:draftId/upload-image': 'fenced',
  'POST /api/conversation-drafts/:draftId/delete-image': 'fenced',
  'POST /api/conversations/:name/switch-model': 'target',
  'POST /api/conversations/:name/compact': 'target',
  'POST /api/conversations/:name/compact-and-send': 'target',
  'POST /api/conversations/:name/thinking-level': 'target',
  'POST /api/conversations/:name/resume': 'target',
  'POST /api/lanes/:name/stop': 'target',
  'POST /api/workers/:id/stop': 'target',
  'POST /api/conversations': 'fenced',
  'POST /api/workers': 'fenced',
  'POST /api/lanes': 'fenced',
  'POST /api/machines/work/conversations': 'fenced',
  'POST /api/machines/work/workers': 'fenced',
  'POST /api/machines/work/issues/:id/start': 'fenced',
  'POST /api/machines/work/projects': 'fenced',
  'POST /api/machines/work/lanes': 'fenced',
  'POST /api/machines/work/lanes/:name/reap': 'fenced',
  'POST /api/fleet/conversations': 'fenced',
  'POST /api/fleet/workers': 'fenced',
  'POST /api/fleet/workers/:id/stop': 'fenced',
  'POST /api/fleet/issues/:id/start': 'fenced',
  'POST /api/backend-restart-recovery/resume-all': 'fenced',
  'POST /api/backend-restart-recovery/dismiss': 'fenced',
  'POST /api/backend-restart-recovery/stop': 'fenced',
  'POST /api/usage-limit-hold/resume-all': 'fenced',
  'POST /api/usage-limit-hold/stop': 'fenced',
  'POST /api/usage-limit-hold/:id/auto-continue': 'fenced',
  'POST /api/usage-limit-hold/:id/resume': 'fenced',
  'POST /api/plan-usage/refresh': 'fenced',
  'POST /api/versions/self/update': 'fenced',
  'DELETE /api/versions/self/update': 'fenced',
  'POST /api/ui/open': 'fenced',
  'POST /api/orders': 'fenced',
  'PATCH /api/orders/:id': 'fenced',
  'POST /api/orders/:id/start': 'fenced',
  'POST /api/orders/:id/items': 'fenced',
  'PATCH /api/orders/:id/items/:issue': 'fenced',
  'DELETE /api/orders/:id/items/:issue': 'fenced',
  'POST /api/skills/packs/preview': 'fenced',
  'POST /api/skills/packs': 'fenced',
  'PUT /api/skills/overrides': 'fenced',
  'POST /api/self/workers': 'handler',
  'POST /api/self/lanes': 'handler',
  'POST /api/self/skills': 'handler',
  'POST /api/self/lanes/report': 'handler',
  'POST /api/self/tasks/claim': 'handler',
  'POST /api/self/tasks/done': 'handler',
  'POST /api/self/tasks/block': 'handler',
  'POST /api/self/done': 'handler',
  'POST /api/self/handoff': 'handler',
  'POST /api/self/worker-report': 'handler',
  'POST /api/self/secret-requests': 'handler',
  'POST /api/self/machine-link-requests': 'handler',
  'POST /api/self/memory/facts': 'handler',
  'POST /api/self/pull-request-watches': 'handler',
  'DELETE /api/self/pull-request-watches/:id': 'handler',
  'POST /api/self/pull-requests': 'handler',
  'POST /api/agents/:id/heartbeat': 'handler',
  'POST /api/agents/:id/work-complete': 'handler',
  'POST /api/agents/:id/stuck': 'handler',
  'POST /api/agents/:id/plan-checklist': 'handler',
  'POST /api/agents/:id/classify-completion': 'handler',
  'POST /api/hooks/turn-complete': 'handler',
  'POST /api/hooks/user-prompt-submit': 'handler',
  'POST /api/hooks/permission-event': 'handler',
  'POST /api/memory/inject': 'handler',
  'POST /api/memory/session/start': 'handler',
  'POST /api/memory/turn': 'handler',
  'POST /api/internal/agents/:id/permissions/request': 'handler',
  'POST /api/specialists/:name/auto-complete': 'handler',
  'POST /api/issues/:id/complete-planning': 'handler',
  'PUT /api/phones/self/push-key': 'handler',
  'PUT /api/phones/self/notification-preferences': 'handler',
  'DELETE /api/phones/self': 'handler',
  // PAN-6042: the caller comes from the credential and reaches only its own issue's or
  // conversation's tabs (another tab answers tab_not_found), judged in the browser-agent handler.
  'POST /api/browser/agent/open': 'handler',
  'POST /api/browser/agent/close': 'handler',
  'POST /api/browser/agent/release': 'handler',
  'POST /api/browser/agent/navigate': 'handler',
  'POST /api/browser/agent/act': 'handler',
  'POST /api/browser/agent/evaluate': 'handler',
  'POST /api/browser/agent/dialog': 'handler',
  'POST /api/browser/agent/resize': 'handler',
  'POST /api/browser/agent/appearance': 'handler',
  // PAN-6043: the observe and environment writes follow the same caller and scope rule.
  'POST /api/browser/agent/capture': 'handler',
  'POST /api/browser/agent/intercept': 'handler',
  'POST /api/browser/agent/emulate': 'handler',
  'POST /api/browser/agent/cookies': 'handler',
  'POST /api/browser/agent/storage': 'handler',
  'POST /api/browser/agent/clipboard': 'handler',
  'POST /api/browser/agent/download': 'handler',
  'POST /api/browser/agent/recording': 'handler',
  // PAN-6264: a machine-wide pause is operator-wide state, fenced the same as /api/ui/open.
  'POST /api/notifications/pause': 'fenced',
  // PAN-6047: the machine door that stops a dev server; machine credentials only, fenced here too.
  'POST /api/machines/dev-servers/stop': 'fenced',
};

describe('every write an agent token can reach is classified for isolated tokens (PAN-5754)', () => {
  const rows = ROUTE_SCOPES.filter((row) => row.method !== 'GET' && (row.scope === 'operate' || row.scope === 'tell'));

  it('has a class for each row', () => {
    expect(rows.map((row) => `${row.method} ${row.path}`).filter((key) => !(key in ISOLATED_ROUTE_CLASS))).toEqual([]);
  });

  it('fences each fenced and target row for a session that is not an allowed target', () => {
    for (const row of rows) {
      const kind = ISOLATED_ROUTE_CLASS[`${row.method} ${row.path}`];
      const path = row.path.replace(/:[^/]+/g, 'someone-else');
      const verdict = isolatedAgentFence(work, row.method, path, deps());
      if (kind === 'handler') expect(verdict, `${row.method} ${row.path}`).toBeNull();
      else expect(verdict, `${row.method} ${row.path}`).toBe(ISOLATED_FENCED);
    }
  });
});
