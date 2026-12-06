import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendPane, ResourceActionRequestItem } from '@overdeck/contracts';

import {
  executeResourceActions,
  previewResourceActions,
  resetResourceActionTokensForTests,
  TargetNotShownError,
  type ActionDoorDeps,
  type ResolvedActionItem,
  type ResourceActionExecuteResponse,
  type ResourceActionHandler,
  type ResourceActionHandlers,
  type ResourceActionRecheck,
} from '../../../../src/dashboard/server/routes/resources/action-door.js';
import type { HeldAgent, HeldIssue, HeldResources } from '../../../../src/dashboard/server/routes/resources/held-by-issue.js';

/**
 * PAN-5845 WI-3: the resource action door — targets from the page snapshot,
 * the deny-by-default merge refusal, single-use expiring confirm tokens, and
 * execute-time re-checks. A fake handler table; no real pane is touched.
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
    lastActivity: null,
    memoryBytes: 100,
    conversation: null,
    ...overrides,
  };
}

function issueRow(issueId: string, liveAgents: HeldAgent[]): HeldIssue {
  return {
    issueId,
    title: null,
    liveAgents,
    finishedCount: 0,
    finishedMemoryBytes: 0,
    paneCount: liveAgents.length,
    stack: null,
    flyMachine: null,
    workspacePath: `/ws/${issueId.toLowerCase()}`,
    remoteAgents: [],
    memoryBytes: 0,
    usdPerHour: null,
  };
}

function buildHeld(): HeldResources {
  return {
    issues: [issueRow('PAN-1', [agent('p1', 'PAN-1')]), issueRow('PAN-2', [agent('p2', 'PAN-2')])],
    conversations: [],
    finished: [agent('f3', 'PAN-3', { state: 'done' })],
    unmanagedPanes: [],
    liveAgentCount: 2,
  };
}

function pane(id: string, overrides: Partial<BackendPane> = {}): BackendPane {
  return { id, agentId: `agent-${id}`, harness: 'claude-code', model: 'claude-opus-5', state: 'idle', ...overrides };
}

const executed: string[] = [];
const failOn = new Set<string>();

function fakeHandler(targetClass: 'live' | 'finished'): ResourceActionHandler {
  return {
    resolve(item: ResourceActionRequestItem, held: HeldResources): ResolvedActionItem[] {
      const list = targetClass === 'finished' ? held.finished : held.issues.flatMap((row) => row.liveAgents);
      const found = list.find((candidate) => candidate.paneId === item.target);
      if (!found) throw new TargetNotShownError(`${item.target} is not shown on the Resources page`);
      return [{
        action: item.action,
        targetId: found.paneId,
        paneId: found.paneId,
        agentId: found.agentId,
        issueId: found.issueId,
        conversationName: null,
        label: found.paneId,
        ramBytes: found.memoryBytes,
        diskBytes: null,
        lastActivity: found.lastActivity,
        targetClass,
        refusal: null,
      }];
    },
    title: () => 'Fake title',
    confirmLabel: () => 'Do it',
    whatHappens: () => ['Something happens'],
    execute: (item) => Effect.sync(() => {
      executed.push(item.targetId);
      return failOn.has(item.targetId) ? { outcome: 'failed', error: 'x' } as const : { outcome: 'done' } as const;
    }),
  };
}

/** PAN-5846: a disk-like target with no pane. `alias` maps request targets onto one target id. */
interface DiskTarget { targetId: string; issueId: string | null; diskBytes: number; refusal: string | null }
const diskTargets: Record<string, DiskTarget> = {};
const rechecks: Record<string, ResourceActionRecheck> = {};

function nonPaneHandler(withRecheck: boolean): ResourceActionHandler {
  const handler: ResourceActionHandler = {
    resolve(item: ResourceActionRequestItem): ResolvedActionItem[] {
      const found = diskTargets[item.target ?? ''];
      if (!found) throw new TargetNotShownError(`${item.target} is not shown on the Resources page`);
      return [{
        action: item.action,
        targetId: found.targetId,
        paneId: null,
        agentId: null,
        issueId: found.issueId,
        conversationName: null,
        label: found.targetId,
        ramBytes: null,
        diskBytes: found.diskBytes,
        lastActivity: null,
        targetClass: null,
        refusal: found.refusal,
      }];
    },
    title: () => 'Disk title',
    confirmLabel: () => 'Reclaim',
    whatHappens: () => ['Frees disk'],
    execute: (item) => Effect.sync(() => {
      executed.push(item.targetId);
      return { outcome: 'done' } as const;
    }),
  };
  if (withRecheck) handler.recheckTarget = (item) => Effect.succeed(rechecks[item.targetId] ?? 'ok');
  return handler;
}

const diskHandlers: ResourceActionHandlers = { 'agent-stop': nonPaneHandler(true) };
const diskHandlersNoRecheck: ResourceActionHandlers = { 'agent-stop': nonPaneHandler(false) };

function diskPreview(targets: string[], table: ResourceActionHandlers = diskHandlers) {
  return previewResourceActions({ items: targets.map((target) => ({ action: 'agent-stop', target })) }, table, deps());
}

const handlers: ResourceActionHandlers = {
  'agent-stop': fakeHandler('live'),
  'agent-release': fakeHandler('finished'),
};

let held: HeldResources | null;
let livePanes: BackendPane[];
let slotHolders: ReadonlySet<string> | null;
let journals: Record<string, ReturnType<ActionDoorDeps['readJournal']>>;
let tokenCounter = 0;

function deps(): ActionDoorDeps {
  return {
    held: () => held,
    livePanes: async () => livePanes,
    mergeSlotHolders: () => slotHolders,
    workspaceFor: (issueId) => `/ws/${issueId.toLowerCase()}`,
    readJournal: (workspacePath) => (workspacePath in journals ? journals[workspacePath] : []),
    now: () => Date.now(),
    newToken: () => `tok-${++tokenCounter}`,
  };
}

function preview(items: unknown[]) {
  return previewResourceActions({ items }, handlers, deps());
}

function runExecute(request: unknown, table: ResourceActionHandlers = handlers): Promise<ResourceActionExecuteResponse> {
  // The fake handlers need no EventStoreService.
  return Effect.runPromise(executeResourceActions(request, table, deps()) as Effect.Effect<ResourceActionExecuteResponse>);
}

function execute(confirmToken: string | null | undefined): Promise<ResourceActionExecuteResponse> {
  return runExecute({ confirmToken });
}

function tokenOf(result: ReturnType<typeof preview>): string {
  if (result.status !== 200 || !result.body.confirmToken) throw new Error(`no token: ${JSON.stringify(result.body)}`);
  return result.body.confirmToken;
}

beforeEach(() => {
  held = buildHeld();
  livePanes = [pane('p1'), pane('p2'), pane('f3', { state: 'done' })];
  slotHolders = new Set();
  journals = {};
  executed.length = 0;
  failOn.clear();
  for (const key of Object.keys(diskTargets)) delete diskTargets[key];
  for (const key of Object.keys(rechecks)) delete rechecks[key];
  diskTargets['docker:volumes'] = { targetId: 'docker:volumes', issueId: null, diskBytes: 500, refusal: null };
  diskTargets['venv:PAN-7'] = { targetId: 'venv:PAN-7', issueId: 'PAN-7', diskBytes: 700, refusal: null };
  // A second request target for the same entry (issue id instead of entry id).
  diskTargets['PAN-7'] = diskTargets['venv:PAN-7'];
  diskTargets['venv:PAN-8'] = { targetId: 'venv:PAN-8', issueId: null, diskBytes: 1000, refusal: 'Refused: an agent of PAN-8 is live' };
});

afterEach(() => {
  resetResourceActionTokensForTests();
  vi.useRealTimers();
});

describe('previewResourceActions', () => {
  it('rejects an unknown action id with 400', () => {
    expect(preview([{ action: 'deep-wipe', target: 'p1' }])).toEqual({ status: 400, body: { error: 'Unknown resource action: deep-wipe' } });
  });

  it('rejects a catalog action that has no handler, and an empty items list', () => {
    expect(preview([{ action: 'finished-release-all' }])).toMatchObject({ status: 400, body: { error: 'Unknown resource action: finished-release-all' } });
    expect(preview([])).toMatchObject({ status: 400, body: { error: 'items must be a non-empty array' } });
    expect(preview([{ action: 'agent-stop' }])).toMatchObject({ status: 400, body: { error: 'agent-stop needs a target' } });
  });

  it('rejects a catalog reclaim id whose handler is not in the table (PAN-5846)', () => {
    expect(preview([{ action: 'reclaim-docker-volumes' }])).toEqual({ status: 400, body: { error: 'Unknown resource action: reclaim-docker-volumes' } });
  });

  it('returns 404 naming a target that is not on the page', () => {
    const result = preview([{ action: 'agent-stop', target: 'w9:p9' }]);
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ error: expect.stringContaining('w9:p9') });
  });

  it('returns 503 while the snapshot is warming', () => {
    held = null;
    expect(preview([{ action: 'agent-stop', target: 'p1' }])).toEqual({ status: 503, body: { error: 'Resources snapshot is warming' } });
  });

  it('refuses an item whose issue holds its merge slot, with no token when nothing can run', () => {
    slotHolders = new Set(['PAN-1']);
    const result = preview([{ action: 'agent-stop', target: 'p1' }]);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.items[0]?.refusal).toBe('Refused: a merge run is in progress for PAN-1 (#5834)');
    expect(result.body.confirmToken).toBeNull();
    expect(result.body.expiresAt).toBeNull();
  });

  it('refuses when the merge queue cannot be read', () => {
    slotHolders = null;
    const result = preview([{ action: 'agent-stop', target: 'p1' }]);
    expect(result.status === 200 && result.body.items[0]?.refusal).toBe(
      'Refused: the merge queue cannot be read, so a merge run for PAN-1 cannot be ruled out',
    );
  });

  it('refuses when the pipeline journal cannot be read', () => {
    journals['/ws/pan-1'] = null;
    const result = preview([{ action: 'agent-stop', target: 'p1' }]);
    expect(result.status === 200 && result.body.items[0]?.refusal).toBe(
      "Refused: PAN-1's pipeline journal cannot be read, so a merge run cannot be ruled out",
    );
  });

  it('refuses when the project cannot be found', () => {
    const result = previewResourceActions(
      { items: [{ action: 'agent-stop', target: 'p1' }] },
      handlers,
      { ...deps(), workspaceFor: () => { throw new Error('no project'); } },
    );
    expect(result.status === 200 && result.body.items[0]?.refusal).toBe(
      "Refused: cannot find PAN-1's project, so a merge run cannot be ruled out",
    );
  });

  it('refuses an issue with an open merge.attempted in its journal, and keeps the other item runnable', () => {
    journals['/ws/pan-1'] = [{ at: new Date().toISOString(), type: 'merge.attempted', issueId: 'PAN-1' }];
    const result = preview([{ action: 'agent-stop', target: 'p1' }, { action: 'agent-stop', target: 'p2' }]);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.items.map((item) => item.refusal)).toEqual(['Refused: a merge run is in progress for PAN-1 (#5834)', null]);
    expect(result.body.confirmToken).not.toBeNull();
    expect(result.body.ramBytesFreed).toBe(100);
  });

  it('titles a mixed request by its item count', () => {
    const result = preview([{ action: 'agent-stop', target: 'p1' }, { action: 'agent-release', target: 'f3' }]);
    expect(result).toMatchObject({ status: 200, body: { title: '2 actions', confirmLabel: 'Run 2 actions' } });
  });
});

describe('executeResourceActions', () => {
  it('runs the previewed items and is single use', async () => {
    const token = tokenOf(preview([{ action: 'agent-stop', target: 'p1' }]));
    const first = await execute(token);
    expect(first).toMatchObject({ status: 200, body: { ok: true, items: [{ paneId: 'p1', outcome: 'done' }] } });
    expect(await execute(token)).toEqual({ status: 422, body: { error: 'Invalid or expired confirmation token.' } });
    expect(executed).toEqual(['p1']);
  });

  it('rejects an expired token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    const token = tokenOf(preview([{ action: 'agent-stop', target: 'p1' }]));
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    expect(await execute(token)).toEqual({ status: 422, body: { error: 'Invalid or expired confirmation token.' } });
    expect(executed).toEqual([]);
  });

  it('rejects a missing or unknown token', async () => {
    expect((await execute(undefined)).status).toBe(422);
    expect((await execute('nope')).status).toBe(422);
  });

  it('refuses an item whose merge run started after preview', async () => {
    const token = tokenOf(preview([{ action: 'agent-stop', target: 'p1' }]));
    slotHolders = new Set(['PAN-1']);
    const result = await execute(token);
    expect(result).toMatchObject({
      status: 200,
      body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: a merge run is in progress for PAN-1 (#5834)' }] },
    });
    expect(executed).toEqual([]);
  });

  it('reports a pane that is gone, or now holds another agent, as gone', async () => {
    const token = tokenOf(preview([{ action: 'agent-stop', target: 'p1' }, { action: 'agent-stop', target: 'p2' }]));
    livePanes = [pane('p2', { agentId: 'agent-other' })];
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ paneId: 'p1', outcome: 'gone' }, { paneId: 'p2', outcome: 'gone' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses a finished item whose pane started working again', async () => {
    const token = tokenOf(preview([{ action: 'agent-release', target: 'f3' }]));
    // The held snapshot is stale and still lists f3 as finished; the live pane reads working.
    livePanes = [pane('f3', { state: 'working' })];
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'refused', error: 'Refused: it started working again' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses an item no longer listed in its preview class', async () => {
    const token = tokenOf(preview([{ action: 'agent-release', target: 'f3' }]));
    held = { ...buildHeld(), finished: [], issues: [issueRow('PAN-3', [agent('f3', 'PAN-3')])] };
    const result = await execute(token);
    expect(result).toMatchObject({ body: { items: [{ outcome: 'refused', error: 'Refused: no longer finished' }] } });
    expect(executed).toEqual([]);
  });

  it('keeps going after a failed item and reports ok: false', async () => {
    failOn.add('p1');
    const token = tokenOf(preview([{ action: 'agent-stop', target: 'p1' }, { action: 'agent-stop', target: 'p2' }]));
    const result = await execute(token);
    expect(result).toMatchObject({
      status: 200,
      body: { ok: false, items: [{ paneId: 'p1', outcome: 'failed', error: 'x' }, { paneId: 'p2', outcome: 'done' }] },
    });
    expect(executed).toEqual(['p1', 'p2']);
  });

  it('reports a handler defect as that item failing and still runs the next item', async () => {
    const throwing: ResourceActionHandlers = {
      ...handlers,
      'agent-stop': { ...fakeHandler('live'), execute: (item) => item.paneId === 'p1' ? Effect.die(new Error('boom')) : fakeHandler('live').execute(item, null) },
    };
    const token = tokenOf(previewResourceActions({ items: [{ action: 'agent-stop', target: 'p1' }, { action: 'agent-stop', target: 'p2' }] }, throwing, deps()));
    const result = await runExecute({ confirmToken: token }, throwing);
    expect(result.body).toMatchObject({ ok: false, items: [{ outcome: 'failed', error: 'boom' }, { outcome: 'done' }] });
  });
});

describe('non-pane targets (PAN-5846 WI-1A)', () => {
  it('dedupes two request items that resolve to one target id', () => {
    const result = diskPreview(['venv:PAN-7', 'PAN-7']);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.items).toHaveLength(1);
    expect(result.body.items[0]).toMatchObject({ targetId: 'venv:PAN-7', paneId: null, diskBytes: 700 });
  });

  it('sums diskBytesFreed over non-refused items only', () => {
    const result = diskPreview(['docker:volumes', 'venv:PAN-8']);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.items.map((item) => item.refusal)).toEqual([null, 'Refused: an agent of PAN-8 is live']);
    expect(result.body.diskBytesFreed).toBe(500);
    expect(result.body.ramBytesFreed).toBe(0);
    expect(result.body.unmeasuredCount).toBe(0);
  });

  it('pane items carry their pane id as target id and no disk bytes', () => {
    const result = preview([{ action: 'agent-stop', target: 'p1' }]);
    expect(result.status === 200 && result.body.items[0]).toMatchObject({ targetId: 'p1', paneId: 'p1', diskBytes: null });
    expect(result.status === 200 && result.body.diskBytesFreed).toBe(0);
  });

  it('executes a non-pane item through recheckTarget with no live pane', async () => {
    const token = tokenOf(diskPreview(['docker:volumes']));
    livePanes = [];
    const result = await runExecute({ confirmToken: token }, diskHandlers);
    expect(result).toMatchObject({
      status: 200,
      body: { ok: true, items: [{ targetId: 'docker:volumes', paneId: null, outcome: 'done' }] },
    });
    expect(executed).toEqual(['docker:volumes']);
  });

  it('reports gone when recheckTarget says the target vanished, without executing', async () => {
    const token = tokenOf(diskPreview(['docker:volumes']));
    rechecks['docker:volumes'] = 'gone';
    const result = await runExecute({ confirmToken: token }, diskHandlers);
    expect(result).toMatchObject({ body: { ok: false, items: [{ targetId: 'docker:volumes', outcome: 'gone' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses with the text recheckTarget returns', async () => {
    const token = tokenOf(diskPreview(['docker:volumes']));
    rechecks['docker:volumes'] = { refusal: 'Refused: /x is protected (transcripts)' };
    const result = await runExecute({ confirmToken: token }, diskHandlers);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: /x is protected (transcripts)' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses a non-pane item whose handler has no recheckTarget', async () => {
    const token = tokenOf(diskPreview(['docker:volumes'], diskHandlersNoRecheck));
    const result = await runExecute({ confirmToken: token }, diskHandlersNoRecheck);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: this target cannot be checked again' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses a non-pane item whose issue holds a merge slot at execute', async () => {
    const token = tokenOf(diskPreview(['venv:PAN-7']));
    slotHolders = new Set(['PAN-7']);
    const result = await runExecute({ confirmToken: token }, diskHandlers);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: a merge run is in progress for PAN-7 (#5834)' }] } });
    expect(executed).toEqual([]);
  });

  it('refuses a non-pane item with an issue while the snapshot is warming at execute', async () => {
    const token = tokenOf(diskPreview(['venv:PAN-7']));
    held = null;
    const result = await runExecute({ confirmToken: token }, diskHandlers);
    expect(result).toMatchObject({ body: { ok: false, items: [{ outcome: 'refused', error: 'Refused: Resources snapshot is warming' }] } });
    expect(executed).toEqual([]);
  });
});
