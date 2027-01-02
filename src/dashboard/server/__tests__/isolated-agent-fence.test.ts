import { describe, expect, it } from 'vitest';

import { ROUTE_SCOPES } from '../route-scopes.js';
import {
  ISOLATED_FENCED,
  isolatedAgentFence,
  isolatedLaunchRefusal,
  isolatedTargetAllowed,
  isolatedTargetFor,
  stripPendingQuestionForIsolated,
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

  it('refuses operator-wide writes, and other-than-allowlisted reads too', () => {
    for (const [method, path] of [
      ['POST', '/api/orders'], ['PATCH', '/api/orders/o1'], ['POST', '/api/orders/o1/start'],
      ['PUT', '/api/skills/overrides'], ['POST', '/api/skills/packs'], ['POST', '/api/versions/self/update'],
      ['POST', '/api/usage-limit-hold/resume-all'], ['POST', '/api/ui/open'],
      ['POST', '/api/usage-limit-hold/conv-x/auto-continue'], ['POST', '/api/usage-limit-hold/agent-pan-1/resume'],
    ] as const) {
      expect(isolatedAgentFence(work, method, path, deps()), `${method} ${path}`).toBe(ISOLATED_FENCED);
    }
    // PAN-6231: reads are deny-by-default now, so a GET not on the allowlist is refused.
    // PAN-6711 D-6: the architecture map routes stay off the isolated allowlist.
    for (const path of [
      '/api/usage-limit-hold', '/api/activity', '/api/agent-directory', '/api/costs/summary',
      '/api/projects/p/maps', '/api/projects/p/maps/architecture', '/api/projects/p/map-impact',
      '/api/things', // PAN-8320
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBe(ISOLATED_FENCED);
    }
  });

  it('allows exactly the reads an isolated agent\'s own tooling makes (PAN-6231 deny-by-default)', () => {
    const worker7 = token('agent-pan-1-worker-7', 'agent', 'worker'); // parent is the `lead` conversation
    for (const path of [
      '/api/conversations',                 // the list (pending-question text is stripped in the route)
      '/api/plan-usage', '/api/plan-usage/tightest',
      '/api/fleet/machines',                // the machine list — no conversation content
      '/api/browser/dev-servers', '/api/browser/status',
      '/api/browser/agent/status', '/api/browser/agent/tabs', '/api/browser/agent/notes/t1', // its own browser
      '/api/self/workers', '/api/self/jobs/j1/wait', '/api/self/secret-requests/s1/wait', // its own namespace
      '/api/agent-directory/targets',       // PAN-8207: who can be given work, without the bots
      '/api/agent-directory/match',         // PAN-8208: which of them would get the work
      '/api/playbooks', '/api/playbooks/runs', '/api/playbooks/runs/r1', '/api/playbooks/runs/r1/wait', // PAN-8214: of its own issue, and its own runs; the service judges both
      '/api/skills/packs/available',        // the skill-pack catalog (list_skill_packs)
      // PAN-6698: PR and CI state, and the waits on it.
      '/api/github/pull-requests/by-issue/PAN-1', '/api/github/pull-requests/eltmon/overdeck/42', '/api/github/pull-requests/eltmon/overdeck/42/wait',
      '/api/github/ci/eltmon/overdeck', '/api/github/ci/eltmon/overdeck/wait',
      '/api/github/discussions/eltmon/overdeck/42', // PAN-7309: the filtered text of an issue or PR
      '/api/orders', '/api/orders/o1', '/api/orders/backlog-candidates', '/api/orders/o1/preview-brief', // order-book reads
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBeNull();
    }
    // Its own conversation and its own issue's agent transcripts stay readable by target.
    expect(isolatedAgentFence(work, 'GET', '/api/conversations', deps())).toBeNull();
    expect(isolatedAgentFence(worker7, 'GET', '/api/conversations/lead/messages', deps())).toBeNull();
    expect(isolatedAgentFence(work, 'GET', '/api/agents/agent-pan-1-review/conversation', deps())).toBeNull();
    // lane_status (GET /api/lanes/<name>) is held to the caller's own lanes, like the lane stop.
    const laneSelf = token('lane-a', 'conversation', 'strike'); // a lane reading its own status
    expect(isolatedAgentFence(laneSelf, 'GET', '/api/lanes/lane-a', deps())).toBeNull();
    expect(isolatedAgentFence(laneSelf, 'GET', '/api/lanes/lane-b', deps())).toBe(ISOLATED_FENCED); // a sibling lane
    expect(isolatedAgentFence(work, 'GET', '/api/lanes/lane-a', deps())).toBe(ISOLATED_FENCED);     // not the agent's lane
  });

  it('closes the agent and worker read routes that leaked content (PAN-6231)', () => {
    // These were allowed by the old GET pass-through; deny-by-default refuses them now.
    for (const path of [
      '/api/agents',                        // the listing (carried pendingAskUserQuestion + pendingQuestionPrompt)
      '/api/agents/agent-pan-2/runtime',    // snapshot.waiting.message + channelReply.summary
      '/api/agents/agent-pan-1/runtime',    // even its own issue's agent: runtime is not on the allowlist
      '/api/agents/agent-pan-2/skills',
      '/api/workers/w1/status',             // report body + a dead worker's lastAssistantMessage
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBe(ISOLATED_FENCED);
    }
  });

  it('walks every reachable GET route: each is allowlisted or refused (PAN-6231)', () => {
    // The scopes an isolated agent holds (both OPERATE and REVIEW roles): any GET needing another
    // scope is already refused by the scope gate, so the fence only has to hold these.
    const held = new Set(['read:events', 'read:state', 'read:conversations', 'tell', 'operate']);
    // The routes an isolated agent may read, written here by hand (not derived from the fence), so a
    // drift in either direction fails the test. Self routes and the agent's own browser are allowed
    // by prefix and are not target-sensitive; the exact paths return non-conversation metadata.
    const EXPECT_EXACT = ['/api/conversations', '/api/plan-usage', '/api/plan-usage/tightest', '/api/fleet/machines', '/api/browser/dev-servers', '/api/browser/status', '/api/questions', '/api/agent-directory/targets', '/api/agent-directory/match', '/api/playbooks', '/api/playbooks/runs', '/api/playbooks/runs/foreign-1', '/api/playbooks/runs/foreign-1/wait', '/api/skills/packs/available'];
    const EXPECT_ALLOWED = (path: string): boolean =>
      EXPECT_EXACT.includes(path) || path.startsWith('/api/self/') || path.startsWith('/api/browser/agent/')
      // The four order-book reads, spelled out — not a blanket /api/orders/ prefix (PAN-6231).
      || /^\/api\/orders(\/[^/]+(\/preview-brief)?)?$/.test(path)
      // PAN-6698: PR by issue, and CI state and its wait. The PR-by-number routes take digits only, so
      // the foreign id below is refused; the reverse test above covers them.
      || ['/api/github/pull-requests/by-issue/foreign-1', '/api/github/ci/foreign-1/foreign-1', '/api/github/ci/foreign-1/foreign-1/wait'].includes(path);
    // A lane read is target-checked, so under a foreign id it is refused (not allowlisted): covered
    // by the else branch. The own-lane allow case is in the reverse test above.
    for (const row of ROUTE_SCOPES) {
      if (row.method !== 'GET' || !held.has(row.scope)) continue;
      // Substitute a foreign id for every param, so a target-checked route resolves to someone else.
      const path = row.path.replace(/:[a-zA-Z]+/g, 'foreign-1');
      const verdict = isolatedAgentFence(work, 'GET', path, deps());
      if (EXPECT_ALLOWED(path)) expect(verdict, `${path} should be allowed`).toBeNull();
      else expect(verdict, `${path} should be refused`).toBe(ISOLATED_FENCED);
    }
  });

  it('fences a read of another conversation by any spelling the handlers resolve (PAN-6231)', () => {
    const uuid = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9'; // a Claude session id the messages route would resolve
    for (const path of [
      '/api/conversations/flywheel',               // stored name, metadata
      '/api/conversations/flywheel/messages',      // stored name, transcript
      '/api/conversations/flywheel/about',
      '/api/conversations/flywheel/tool-body/t1',
      '/api/conversations/flywheel/tool-body/t1/pictures/0',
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

  it('strips every pending-question content field from list rows only for an isolated caller (PAN-6231)', () => {
    const rows = [
      // The agent-list shape carries all three fields; the conversation-list shape carries only the snapshot.
      { id: 'a', status: 'running', pendingAskUserQuestion: { prompt: 'secret?', options: ['x'] },
        pendingQuestionPrompt: 'the joined question text', pendingQuestionReason: 'user_question' },
      { name: 'b', status: 'idle', pendingAskUserQuestion: { prompt: 'other?' } },
      { name: 'c', status: 'idle' },
    ];
    const stripped = stripPendingQuestionForIsolated(rows, true);
    expect(stripped).toEqual([{ id: 'a', status: 'running' }, { name: 'b', status: 'idle' }, { name: 'c', status: 'idle' }]);
    for (const field of ['pendingAskUserQuestion', 'pendingQuestionPrompt', 'pendingQuestionReason']) {
      expect(stripped[0], field).not.toHaveProperty(field);
    }
    // A non-isolated caller sees the rows unchanged (same reference back).
    expect(stripPendingQuestionForIsolated(rows, false)).toBe(rows);
  });

  it('refuses the sign-in of every conversation, the caller\'s own included, for every method (PAN-8317)', () => {
    const self = token('lane-a', 'conversation', 'strike');
    expect(isolatedAgentFence(self, 'GET', '/api/conversations/lane-a/messages', deps())).toBeNull();
    for (const method of ['GET', 'HEAD', 'POST']) for (const path of ['/api/conversations/lane-a/sign-in', '/api/conversations/lane-a/Sign-In/', '/api/conversations/flywheel/sign-in']) {
      expect(isolatedAgentFence(self, method, path, deps()), `${method} ${path}`).toBe(ISOLATED_FENCED);
    }
  });

  it('refuses a malformed conversation spelling on GET, not just a resolvable one (PAN-6231)', () => {
    for (const path of [
      '/api/conversations/%zz/messages',        // an undecodable segment must not pass as "no target"
      '/api/conversations//flywheel/messages',  // a leading empty segment (double slash) must not pass as the list
    ]) {
      expect(isolatedAgentFence(work, 'GET', path, deps()), path).toBe(ISOLATED_FENCED);
    }
    // The feeds are fenced whether or not they carry a trailing slash.
    expect(isolatedAgentFence(work, 'GET', '/api/palette/search/', deps())).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(work, 'GET', '/api/needs-you/', deps())).toBe(ISOLATED_FENCED);
  });

  it('fences the cross-conversation read feeds and a foreign agent transcript (PAN-6231)', () => {
    for (const path of [
      '/api/conversations/pending-input', '/api/palette/search', '/api/fleet/search',
      '/api/machines/conversations', '/api/machines/needs-you', '/api/fleet/needs-you',
      '/api/needs-you', '/api/needs-you/feeds', '/api/connection-breaks', '/api/push/history', '/api/agent-requests', '/api/to-approve', '/api/trial', '/api/waiting-start', '/events/stream',
      '/api/agents/agent-pan-2/conversation', '/api/agents/agent-pan-2/conversation/tool-body/t1',
      '/api/agents/agent-pan-2/conversation/tool-body/t1/pictures/0',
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

  it('fences a write by numeric conversation id, not only by stored name (PAN-6948)', () => {
    for (const action of ['message', 'stop', 'abort', 'plan-action']) {
      expect(isolatedAgentFence(work, 'POST', `/api/conversations/42/${action}`, deps()), action).toBe(ISOLATED_FENCED);
    }
  });

  it('refuses an isolated conversation linking itself to an issue (PAN-6985)', () => {
    const chat = token('pan-1-chat', 'conversation', 'worker');
    expect(isolatedAgentFence(chat, 'PATCH', '/api/conversations/pan-1-chat/issue', deps())).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(chat, 'PATCH', '/api/conversations/pan-1-chat', deps())).toBeNull();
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

// AC effects.ac2
describe('the session of a managed bot (PAN-8187)', () => {
  const botDeps = (): IsolatedFenceDeps => ({ ...deps(false), botJob: (caller) => (caller.agentId === 'ops' || caller.agentId === 'agent-ops' ? 'mbj_1' : null) });
  const bots = [token('ops', 'conversation', 'conversation'), token('agent-ops', 'agent', 'work')];

  it('reaches its job and the broker only, also while isolation is off and with an operator role', () => {
    for (const bot of bots) {
      for (const [method, path] of [['GET', '/api/managed-bots/jobs/mbj_1'], ['POST', '/api/managed-bots/effects'], ['POST', '/api/managed-bots/mb_1/requests'], ['POST', '/api/managed-bots/jobs/mbj_2/stop'], ['GET', '/api/managed-bots/items'], ['GET', '/api/managed-bots/items/mbi_1'], ['POST', '/api/managed-bots/mb_1/items'], ['POST', '/api/managed-bots/items/mbi_1/change'], ['POST', '/api/managed-bots/items/mbi_1/state'], ['GET', '/api/managed-bots/rules'], ['GET', '/api/managed-bots/rules/mbr_1'], ['POST', '/api/managed-bots/mb_1/rules'], ['POST', '/api/managed-bots/mb_1/rules/preview'], ['POST', '/api/managed-bots/rules/mbr_1/change'], ['POST', '/api/hooks/turn-complete']] as const) {
        expect(isolatedAgentFence(bot, method, path, botDeps()), path).toBeNull();
      }
      for (const [method, path] of [
        ['POST', '/api/self/cli'], ['POST', '/api/self/workers'], ['GET', '/api/self/tasks'], ['GET', '/api/conversations'], ['POST', '/api/conversations/ops/message'], ['POST', '/api/agents/agent-ops/message'],
        ['GET', '/ws/terminal'], ['POST', '/api/managed-bots/effects/mbe_1/decide'], ['POST', '/api/managed-bots/mb_1/grants'], ['GET', '/api/managed-bots/mb_1/memory'], ['POST', '/api/managed-bots/mb_1/memory'], ['GET', '/api/managed-bots/mb_1/context'], ['GET', '/api/managed-bots/mb_1/abilities'], ['POST', '/api/managed-bots/mb_1/tools'], ['POST', '/api/managed-bots/suggestions/mbs_1/decide'], ['GET', '/api/managed-bots/memory/mbn_1'], ['GET', '/api/managed-bots/authority'], ['POST', '/api/bot-tasks'], ['POST', '/api/memory/inject'], ['GET', '/api/plan-usage'],
      ] as const) expect(isolatedAgentFence(bot, method, path, botDeps()), `${method} ${path}`).toBe(ISOLATED_FENCED);
    }
    expect(isolatedAgentFence(bots[1]!, 'POST', '/api/agents/agent-ops/heartbeat', botDeps())).toBeNull();
    expect(isolatedAgentFence(bots[1]!, 'POST', '/api/agents/agent-pan-1/heartbeat', botDeps())).toBe(ISOLATED_FENCED);
  });

  it('leaves every other session as it was', () => {
    expect(isolatedAgentFence(token('chat', 'conversation', 'conversation'), 'POST', '/api/conversations', botDeps())).toBeNull();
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
  'POST /api/questions': 'handler',
  'POST /api/questions/:id/resolve': 'handler',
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
  'POST /api/conversations/:name/restart': 'target',
  'POST /api/conversations/:name/thinking-level': 'target',
  'POST /api/conversations/:name/resume': 'target',
  'POST /api/lanes/:name/stop': 'target',
  'POST /api/workers/:id/stop': 'target',
  'POST /api/conversations': 'fenced',
  'POST /api/workers': 'fenced',
  'POST /api/lanes': 'fenced',
  'POST /api/machines/work/conversations': 'fenced',
  'POST /api/machines/work/bot-turns': 'fenced',
  'POST /api/machines/work/bot-turns/stop': 'fenced',
  'POST /api/machines/work/bot-turns/delete': 'fenced',
  'POST /api/machines/work/bot-handoffs/check': 'fenced',
  'POST /api/machines/work/bot-handoffs': 'fenced',
  'POST /api/machines/work/bot-handoffs/:id/cancel': 'fenced',
  'POST /api/machines/work/bot-handoffs/:id/delete': 'fenced',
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
  'POST /api/backend-restart-recovery/later': 'fenced',
  'POST /api/backend-restart-recovery/stop': 'fenced',
  'POST /api/network/resume-held': 'fenced',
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
  'POST /api/orders/from-epic': 'fenced',
  'PATCH /api/orders/:id/items/:issue': 'fenced',
  'DELETE /api/orders/:id/items/:issue': 'fenced',
  'POST /api/skills/packs/preview': 'fenced',
  'POST /api/skills/packs': 'fenced',
  'PUT /api/skills/overrides': 'fenced',
  'POST /api/self/workers': 'handler',
  'POST /api/agent-directory/log/:id/cancel': 'handler',
  // PAN-8214: the issue comes from the token, and only a run that the agent asked for itself can be changed. A step takes the door of delegate_task.
  'POST /api/playbooks/runs': 'handler',
  'POST /api/playbooks/runs/:id/retry': 'handler',
  'POST /api/playbooks/runs/:id/cancel': 'handler',
  'POST /api/self/workers/:id/stop': 'handler',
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
  'POST /api/self/chat-answer-files': 'handler',
  'POST /api/self/chat-messages': 'handler',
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
  'POST /api/browser/agent/sign-in': 'handler', // PAN-7797: same caller and tab rules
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
  // PAN-6048: restarts an extension on in the caller's own tab's profile, from its prepared folder (D-11).
  'POST /api/browser/agent/extensions/:extensionId/reload': 'handler',
  // PAN-7865: the sender comes from the credential, and the library lets an agent write only to registered agents of its own issue.
  'POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up': 'handler',
  // PAN-6264: a machine-wide pause is operator-wide state, fenced the same as /api/ui/open.
  'POST /api/notifications/pause': 'fenced',
  // PAN-8315: what every page of this Overdeck shows is the operator's choice.
  'PUT /api/home-view': 'fenced',
  // PAN-8316: so is the account that new messages go to.
  'POST /api/start-account': 'fenced',
  'POST /api/trial/start': 'fenced',
  'POST /api/trial/end': 'fenced',
  'POST /api/trial/keep': 'fenced',
  'POST /api/trial/delete': 'fenced',
  // PAN-6047: the machine door that stops a dev server; machine credentials only, fenced here too.
  'POST /api/machines/dev-servers/stop': 'fenced',
  // PAN-6363 D-4: a bot task is an outbound data channel, so an isolated token cannot send one.
  'POST /api/bot-tasks': 'fenced',
  // PAN-6363: the bot side refuses every credential but a bot's OAuth token (403 not-a-bot).
  'POST /api/bot-tasks/:id/claim': 'handler',
  'POST /api/bot-tasks/:id/report': 'handler',
  // PAN-8187: the service takes a request only from a caller with a grant, or from a session that runs a bot's job.
  'POST /api/managed-bots/:id/requests': 'handler',
  'POST /api/managed-bots/jobs/:id/stop': 'handler',
  'POST /api/managed-bots/effects': 'handler',
  'POST /api/managed-bots/:id/chats': 'handler',
  'POST /api/managed-bots/chats/:id/messages': 'handler',
  'POST /api/managed-bots/chats/:id/files': 'handler',
  'POST /api/managed-bots/chats/:id/invite': 'handler',
  'POST /api/managed-bots/chats/:id/remove': 'handler',
  'POST /api/managed-bots/chats/:id/state': 'handler',
  // PAN-8198: an agent is nobody at a bot and in a room. The session of a bot reaches the questions only.
  'POST /api/managed-bots/invites/accept': 'handler',
  'POST /api/managed-bots/:id/shared': 'handler',
  'POST /api/managed-bots/handoffs': 'handler',
  'POST /api/managed-bots/handoffs/:id/cancel': 'handler',
  'POST /api/managed-bots/rooms/:id/posts': 'handler',
  'POST /api/managed-bots/rooms/:id/files': 'handler',
  'POST /api/managed-bots/rooms/:id/stop': 'handler',
  'POST /api/managed-bots/rooms/:id/delete': 'handler',
  'POST /api/managed-bots/:id/memory': 'handler',
  'POST /api/managed-bots/memory/:id/change': 'handler',
  'POST /api/managed-bots/suggestions': 'handler',
  'POST /api/managed-bots/suggestions/:id/decide': 'handler',
  'POST /api/managed-bots/:id/items': 'handler',
  'POST /api/managed-bots/items/:id/change': 'handler',
  'POST /api/managed-bots/items/:id/state': 'handler',
  // PAN-8191: a caller with a grant; the session of a bot is refused.
  'POST /api/managed-bots/:id/work': 'handler',
  'POST /api/managed-bots/layout': 'handler', // PAN-8200: for the operator only; the service refuses every agent
  'POST /api/managed-bots/:id/specialist': 'handler', // PAN-8199: the same
  'POST /api/managed-bots/work/:id/stop': 'handler',
  // PAN-8192: the session of a bot is judged before, and reaches them.
  'POST /api/managed-bots/:id/rules/preview': 'fenced',
  'POST /api/managed-bots/:id/rules': 'fenced',
  'POST /api/managed-bots/rules/:id/change': 'fenced',
  // PAN-6944: attaching a member project; the handler refuses agent tokens as well.
  'POST /api/issues/:id/members': 'fenced',
  // PAN-7807: choosing the home of a ticket; the handler refuses agent tokens as well.
  'POST /api/issue-homes': 'fenced',
  // PAN-7138: what the operator stores for an epic; the handlers refuse agent tokens as well.
  'POST /api/epics/:key/items': 'fenced',
  'POST /api/epics/:key/items/:id/deployed': 'fenced',
  'DELETE /api/epics/:key/items/:id': 'fenced',
  'POST /api/epics/:key/answers': 'fenced',
  // PAN-6985: linking a conversation to a ticket; fenced for every target, the caller included.
  'PATCH /api/conversations/:name/issue': 'fenced',
  // PAN-8317: a sign-in is the operator's.
  'POST /api/conversations/:name/sign-in': 'fenced',
  // PAN-8318: opening a folder puts a window on the operator's screen.
  'POST /api/conversations/:name/files/open': 'fenced',
  // PAN-8319: so does the page of a thing, and its tab is the person's.
  'POST /api/conversations/:name/result/tab': 'fenced',
  'POST /api/conversations/:name/result/open': 'fenced',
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
