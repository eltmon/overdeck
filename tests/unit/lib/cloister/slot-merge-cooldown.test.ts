import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dispatchNextWave, type CoordinateSwarmSlotsDeps } from '../../../../src/lib/cloister/deacon-swarm.js';
import {
  isSlotMergeCoolingDown,
  recordSlotMergeFire,
  resetSlotMergeCooldownForTests,
} from '../../../../src/lib/cloister/slot-merge-cooldown.js';
import { pinnedReleaseEvidence } from '../../../../src/lib/orders/release-dispatch-evidence.js';
import { pinReleaseReceipt } from '../../../../src/lib/orders/release-prereqs.js';
import { getDispatchableItems } from '../../../../src/lib/xbrief/dag.js';
import { analyzeSwarmReadiness } from '../../../../src/lib/xbrief/swarm-readiness.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

describe('slot merge refire cooldown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));
    resetSlotMergeCooldownForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSlotMergeCooldownForTests();
  });

  it('release-dispatch-evidence.ac1: cools down within the 5 s window and not after it', () => {
    const branch = 'feature/svc-42-slot-1';
    expect(isSlotMergeCoolingDown(branch)).toBe(false);

    recordSlotMergeFire(branch);
    expect(isSlotMergeCoolingDown(branch)).toBe(true);

    vi.advanceTimersByTime(4_999);
    expect(isSlotMergeCoolingDown(branch)).toBe(true);
    expect(isSlotMergeCoolingDown('feature/svc-42-slot-2')).toBe(false);

    vi.advanceTimersByTime(1);
    expect(isSlotMergeCoolingDown(branch)).toBe(false);
  });

  it('forgets every branch on reset', () => {
    recordSlotMergeFire('feature/svc-42-slot-1');
    resetSlotMergeCooldownForTests();
    expect(isSlotMergeCoolingDown('feature/svc-42-slot-1')).toBe(false);
  });
});

const LIBRARY = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const OBJECT = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);

function item(id: string, file: string, extra: Partial<XBriefItem> = {}): XBriefItem {
  return {
    id,
    title: id,
    status: 'pending',
    metadata: {
      readiness: 'ready',
      files_scope: [file],
      files_scope_confidence: 'high',
      verify_commands: ['npm test'],
      expected_outputs: ['tests pass'],
    },
    ...extra,
  };
}

function plan(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'svc-42', title: 'Service plan', status: 'active', items, edges: [] },
  } as unknown as XBriefDocument;
}

/** A consumer plan whose first item waits for library v2.4.0 and whose second item is ordinary. */
const consumerPlan = () => plan([
  item('bump-library', 'package.json', { releasePrereqs: [LIBRARY] }),
  item('docs', 'README.md'),
]);

type DispatchDeps = Parameters<typeof dispatchNextWave>[5];

function deps(): NonNullable<DispatchDeps> {
  const fake: Partial<CoordinateSwarmSlotsDeps> = {
    registeredSlotCapacityAvailable: vi.fn(() => true),
    tryReserveSwarmSlot: vi.fn(() => true),
    releaseSwarmSlot: vi.fn(),
    applyTaskOperationToPlanFile: vi.fn(async () => undefined),
    recordSlotAssignment: vi.fn(),
    clearSlotAssignment: vi.fn(),
    spawnRun: vi.fn(async () => undefined),
    shouldDispatch: vi.fn(() => true),
    getMaxSlotIndex: vi.fn(() => 4),
    listSlotAssignments: vi.fn(() => []),
    listReleasedSlotIndexes: vi.fn(() => []),
    getReleasedSlotBranch: vi.fn(() => undefined),
    clearReleasedSlot: vi.fn(async () => undefined),
    listSessionNames: vi.fn(async () => []),
    slotWorktreeExists: vi.fn(() => false),
  };
  return fake as NonNullable<DispatchDeps>;
}

async function dispatch(workspacePath: string, doc: XBriefDocument, fake: NonNullable<DispatchDeps>): Promise<string[]> {
  return dispatchNextWave('SVC-42', workspacePath, doc, {
    issueId: 'SVC-42', merged: [], inFlight: [], pending: [], branches: [], agents: [],
  }, analyzeSwarmReadiness(doc), fake);
}

function dispatchedItemIds(fake: NonNullable<DispatchDeps>): string[] {
  return vi.mocked(fake.spawnRun).mock.calls.map((call) => (call[2] as { slotItemId?: string }).slotItemId ?? '');
}

describe('release evidence at dispatch', () => {
  let root = '';
  let homeWs = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'overdeck-release-dispatch-'));
    homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
    mkdirSync(homeWs, { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function pin(itemId: string, tag = LIBRARY.tag): void {
    pinReleaseReceipt('SVC-42', {
      version: 1,
      issue: 'SVC-42',
      itemId,
      revision: 'r1',
      evidence: [{ ...LIBRARY, tag, object: OBJECT, commit: COMMIT }],
    }, {}, { workspacePath: () => homeWs });
  }

  it('release-dispatch-evidence.ac2: dispatchNextWave skips a waiting item and dispatches the next dispatchable item', async () => {
    const fake = deps();
    const actions = await dispatch(homeWs, consumerPlan(), fake);

    expect(dispatchedItemIds(fake)).toEqual(['docs']);
    expect(actions.some((line) => line.includes('bump-library'))).toBe(false);
  }, 60_000);

  it('release-dispatch-evidence.ac2: the restart pick (first dispatchable item) skips a waiting item', () => {
    const doc = consumerPlan();
    const [first] = getDispatchableItems(doc, new Set(), pinnedReleaseEvidence('SVC-42', homeWs, doc.plan));
    expect(first?.id).toBe('docs');
  }, 60_000);

  it('dispatches the waiting item once its receipt pins the release', async () => {
    pin('bump-library');
    const fake = deps();
    await dispatch(homeWs, consumerPlan(), fake);

    expect(dispatchedItemIds(fake)).toEqual(['bump-library', 'docs']);
    const doc = consumerPlan();
    expect(getDispatchableItems(doc, new Set(), pinnedReleaseEvidence('SVC-42', homeWs, doc.plan))[0]?.id).toBe('bump-library');
  }, 60_000);

  it('keeps waiting when the receipt pins another item or another tag', () => {
    pin('docs');
    pin('bump-library', 'v2.3.0');
    const doc = consumerPlan();
    expect(pinnedReleaseEvidence('SVC-42', homeWs, doc.plan)).toEqual([]);
    expect(getDispatchableItems(doc, new Set(), pinnedReleaseEvidence('SVC-42', homeWs, doc.plan)).map((i) => i.id)).toEqual(['docs']);
  }, 60_000);

  it('reads no journal and returns no evidence for a plan without release waits', () => {
    const doc = plan([item('docs', 'README.md')]);
    expect(pinnedReleaseEvidence('SVC-42', join(root, 'missing'), doc.plan)).toEqual([]);
  });
});
