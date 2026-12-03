import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RESOURCE_ACTION_IDS, type BackendPane } from '@overdeck/contracts';

import {
  executeResourceActions,
  previewResourceActions,
  resetResourceActionTokensForTests,
  type ActionDoorDeps,
  type ResourceActionExecuteResponse,
  type ResourceActionPreviewResponse,
} from '../../../../src/dashboard/server/routes/resources/action-door.js';
import { RESOURCE_ACTION_HANDLERS } from '../../../../src/dashboard/server/routes/resources/actions.js';
import {
  AGENT_ACTION_HANDLERS,
  resetAgentActionDepsForTests,
  setAgentActionDepsForTests,
} from '../../../../src/dashboard/server/routes/resources/agent-actions.js';
import type { HeldAgent, HeldIssue, HeldResources } from '../../../../src/dashboard/server/routes/resources/held-by-issue.js';

/**
 * PAN-5845 WI-4: agent-stop, agent-release and finished-release-all through
 * the real door with fake deps. The stop and conversation doors are seams;
 * no real agent or conversation is stopped.
 */

function agent(paneId: string, issueId: string | null, overrides: Partial<HeldAgent> = {}): HeldAgent {
  return {
    paneId,
    agentId: `agent-${paneId}`,
    issueId,
    role: 'work',
    state: 'idle',
    model: 'claude-opus-5',
    harness: 'claude-code',
    workspace: null,
    lastActivity: '2026-12-03T10:00:00.000Z',
    memoryBytes: 500_000_000,
    conversation: null,
    ...overrides,
  };
}

function row(issueId: string, liveAgents: HeldAgent[], overrides: Partial<HeldIssue> = {}): HeldIssue {
  return {
    issueId,
    title: null,
    liveAgents,
    finishedCount: 0,
    finishedMemoryBytes: 0,
    paneCount: liveAgents.length,
    stack: { composeProject: `feature-${issueId.toLowerCase()}`, running: 2, total: 3 },
    flyMachine: null,
    workspacePath: `/ws/${issueId.toLowerCase()}`,
    remoteAgents: [],
    memoryBytes: 0,
    usdPerHour: null,
    ...overrides,
  };
}

function buildHeld(): HeldResources {
  return {
    issues: [
      row('PAN-1', [agent('p1', 'PAN-1')]),
      row('PAN-2', [agent('p2w', 'PAN-2'), agent('p2r', 'PAN-2', { role: 'review' })]),
      row('PAN-3', [], { finishedCount: 1 }),
      row('PAN-4', [], { finishedCount: 1 }),
      row('PAN-5', [], { finishedCount: 1 }),
    ],
    conversations: [agent('c1', null, { role: 'conversation', conversation: { id: 1, name: 'fix-login', title: null } })],
    finished: [
      agent('f3', 'PAN-3', { role: 'review', state: 'done' }),
      agent('f4', 'PAN-4', { state: 'done', memoryBytes: null }),
      agent('f5', 'PAN-5', { state: 'done' }),
    ],
    unmanagedPanes: [],
    liveAgentCount: 4,
  };
}

let held: HeldResources;
let slotHolders: Set<string>;
const agentStops: Array<{ agentId: string; stopDocker: boolean }> = [];
const conversationStops: string[] = [];

function doorDeps(): ActionDoorDeps {
  const panes: BackendPane[] = [
    ...held.issues.flatMap((issue) => issue.liveAgents),
    ...held.conversations,
    ...held.finished,
  ].map((heldAgent) => ({ id: heldAgent.paneId, agentId: heldAgent.agentId, harness: 'claude-code', model: 'm', state: heldAgent.state }));
  let counter = 0;
  return {
    held: () => held,
    livePanes: async () => panes,
    mergeSlotHolders: () => slotHolders,
    workspaceFor: (issueId) => `/ws/${issueId.toLowerCase()}`,
    readJournal: () => [],
    now: () => Date.now(),
    newToken: () => `tok-${++counter}`,
  };
}

function preview(items: unknown[]): Extract<ResourceActionPreviewResponse, { status: 200 }>['body'] {
  const result = previewResourceActions({ items }, AGENT_ACTION_HANDLERS, doorDeps());
  if (result.status !== 200) throw new Error(`preview ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}

async function execute(token: string | null): Promise<ResourceActionExecuteResponse> {
  return Effect.runPromise(
    executeResourceActions({ confirmToken: token }, AGENT_ACTION_HANDLERS, doorDeps()) as Effect.Effect<ResourceActionExecuteResponse>,
  );
}

beforeEach(() => {
  held = buildHeld();
  slotHolders = new Set();
  agentStops.length = 0;
  conversationStops.length = 0;
  setAgentActionDepsForTests({
    stopAgentProgram: (agentId, options) => Effect.sync(() => {
      agentStops.push({ agentId, stopDocker: options.stopDocker });
      return { outcome: 'closed' } as const;
    }),
    stopConversation: async (name) => {
      conversationStops.push(name);
      return { status: 200 };
    },
  });
});

afterEach(() => {
  resetAgentActionDepsForTests();
  resetResourceActionTokensForTests();
});

describe('agent-stop', () => {
  it('stops the Docker stack when the agent is the only one of its issue with a pane', async () => {
    const body = preview([{ action: 'agent-stop', target: 'p1' }]);
    expect(body.title).toBe('Stop the work agent of PAN-1');
    expect(body.confirmLabel).toBe('Stop agent');
    expect(body.whatHappens).toContain('Workspace and branch are kept (same as pan kill)');
    expect(body.whatHappens.some((line) => line.startsWith('Also stops the Docker stack feature-pan-1 (2 of 3 containers running)'))).toBe(true);
    expect(body.whatHappens).toContain('Frees 500 MB RAM');
    expect(body.items[0]?.label).toBe('PAN-1 work agent · idle · claude-opus-5  (pane p1)');

    const result = await execute(body.confirmToken);
    expect(result).toMatchObject({ status: 200, body: { ok: true } });
    expect(agentStops).toEqual([{ agentId: 'agent-p1', stopDocker: true }]);
  });

  it('keeps the Docker stack running while another agent of the issue is live', async () => {
    const body = preview([{ action: 'agent-stop', target: 'p2r' }]);
    expect(body.title).toBe('Stop the review agent of PAN-2');
    expect(body.whatHappens).toContain('The Docker stack feature-pan-2 keeps running: 1 other agent of PAN-2 still has a pane');

    await execute(body.confirmToken);
    expect(agentStops).toEqual([{ agentId: 'agent-p2r', stopDocker: false }]);
  });

  it('stops a conversation through the conversation door, never the agent stop door', async () => {
    const body = preview([{ action: 'agent-stop', target: 'c1' }]);
    expect(body.title).toBe('Stop conversation fix-login');
    expect(body.confirmLabel).toBe('Stop');
    expect(body.whatHappens[0]).toBe('The conversation is kept and can be resumed later; its transcript is kept');

    await execute(body.confirmToken);
    expect(conversationStops).toEqual(['fix-login']);
    expect(agentStops).toEqual([]);
  });

  it('resolves a target by agent id and by conversation name (D3)', () => {
    expect(preview([{ action: 'agent-stop', target: 'agent-p1' }]).items[0]?.paneId).toBe('p1');
    expect(preview([{ action: 'agent-stop', target: 'fix-login' }]).items[0]?.paneId).toBe('c1');
  });

  it('refuses a finished pane', () => {
    const body = preview([{ action: 'agent-stop', target: 'f3' }]);
    expect(body.items[0]?.refusal).toBe('Refused: already finished; use Release session');
    expect(body.confirmToken).toBeNull();
  });

  it('refuses a conversation pane with no conversation record', () => {
    held.conversations = [agent('c2', null, { role: 'conversation' })];
    expect(preview([{ action: 'agent-stop', target: 'c2' }]).items[0]?.refusal).toBe('Refused: no conversation record matches this pane');
  });

  it('reports a failed close as a failed item', async () => {
    setAgentActionDepsForTests({ stopAgentProgram: () => Effect.succeed({ outcome: 'failed', reason: 'pane would not close' } as const) });
    const result = await execute(preview([{ action: 'agent-stop', target: 'p1' }]).confirmToken);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'failed', error: 'pane would not close' }] } });
  });
});

describe('agent-release', () => {
  it('releases a finished issue session without touching the Docker stack', async () => {
    const body = preview([{ action: 'agent-release', target: 'f3' }]);
    expect(body.title).toBe('Release finished session PAN-3 review');
    expect(body.confirmLabel).toBe('Release session');
    expect(body.whatHappens).toContain('The Docker stack is not touched');
    expect(body.items[0]?.label).toBe('PAN-3 review session · finished · claude-opus-5  (pane f3)');
    expect(body.items[0]?.lastActivity).toBe('2026-12-03T10:00:00.000Z');

    await execute(body.confirmToken);
    expect(agentStops).toEqual([{ agentId: 'agent-f3', stopDocker: false }]);
  });

  it('refuses a live agent', () => {
    expect(preview([{ action: 'agent-release', target: 'p1' }]).items[0]?.refusal).toBe('Refused: still live; use Stop');
  });

  it('returns 404 for a target that is not on the page', () => {
    const result = previewResourceActions({ items: [{ action: 'agent-release', target: 'w9:p9' }] }, AGENT_ACTION_HANDLERS, doorDeps());
    expect(result).toEqual({ status: 404, body: { error: 'w9:p9 is not shown on the Resources page' } });
  });
});

describe('finished-release-all', () => {
  it('previews every finished session, refuses the merging one and releases the other two', async () => {
    slotHolders = new Set(['PAN-5']);
    const body = preview([{ action: 'finished-release-all' }]);
    expect(body.title).toBe('Release all 3 finished sessions');
    expect(body.items).toHaveLength(3);
    expect(body.items.filter((item) => item.refusal !== null).map((item) => item.paneId)).toEqual(['f5']);
    expect(body.whatHappens).toEqual([
      'Frees 500 MB RAM (1 not measured)',
      'Transcripts are kept',
      '1 session of an issue with a merge run in progress is left as it is',
    ]);

    const result = await execute(body.confirmToken);
    expect(agentStops).toEqual([
      { agentId: 'agent-f3', stopDocker: false },
      { agentId: 'agent-f4', stopDocker: false },
    ]);
    expect(result).toMatchObject({ body: { ok: true } });
  });

  it('titles an empty Finished group and gives no token', () => {
    held.finished = [];
    const body = preview([{ action: 'finished-release-all' }]);
    expect(body.title).toBe('No finished sessions');
    expect(body.confirmToken).toBeNull();
  });
});

// PAN-5846: catalog ids whose handlers land in a later plan item; each item removes its ids.
const HANDLER_PENDING = new Set<string>([
  'reclaim-docker-volumes',
  'reclaim-docker-images',
  'reclaim-docker-build-cache',
  'reclaim-venv',
  'reclaim-cache-npm',
  'reclaim-cache-bun',
  'reclaim-cache-uv',
]);

describe('the route handler table (FR-11)', () => {
  it('has a handler for every catalog id', () => {
    for (const id of RESOURCE_ACTION_IDS) {
      if (HANDLER_PENDING.has(id)) continue;
      expect(RESOURCE_ACTION_HANDLERS[id], id).toBeDefined();
    }
  });
});
