import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractACFromDocument, formatAcceptanceCriteria } from '../acceptance-criteria.js';
import type { XBriefDocument } from '../types.js';
import type { AcceptanceCriterion } from '../acceptance-criteria.js';
import { readWorkspacePlan } from '../io.js';
import type { XBriefReadError } from '../io.js';

// Moved here from src/lib/xbrief/acceptance-criteria.ts, which no production code called (PAN-3958 CH-8).
/**
 * Extract all acceptance criteria from an xBRIEF plan.
 *
 * Reads the merged xBRIEF plan and returns all child items
 * where metadata.kind === 'acceptance_criterion', enriched with parent
 * task context.
 *
 * @returns Array of acceptance criteria, or empty array if no plan exists
 *          or no AC are found (legacy workspace compatibility).
 */
const extractAcceptanceCriteria = (
  workspacePath: string,
): Effect.Effect<AcceptanceCriterion[], XBriefReadError> =>
  Effect.gen(function* () {
    const doc = yield* readWorkspacePlan(workspacePath);
    if (!doc) return [];
    return extractACFromDocument(doc);
  });

let PROJECT_ROOT: string;
let WORKSPACE_PATH: string;
const ISSUE_ID = 'PAN-200';
const SPEC_FILENAME = '2026-01-01-PAN-200-test-plan.xbrief.json';

function makePlanWithAC(items: Array<{
  id: string;
  title: string;
  status?: string;
  metadata?: Record<string, unknown>;
  subItems?: Array<{ id: string; title: string; status?: string; kind?: string }>;
}>): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: 'TEST',
      title: 'Test Plan',
      status: 'active',
      items: items.map(i => ({
        id: i.id,
        title: i.title,
        status: (i.status ?? 'pending') as any,
        metadata: i.metadata,
        subItems: i.subItems?.map(s => ({
          id: s.id,
          title: s.title,
          status: (s.status ?? 'pending') as any,
          metadata: { kind: s.kind ?? 'acceptance_criterion' },
        })),
      })),
      edges: [],
    },
  };
}

function writePlan(doc: XBriefDocument): void {
  const specsDir = join(PROJECT_ROOT, '.pan', 'specs');
  mkdirSync(specsDir, { recursive: true });
  writeFileSync(join(specsDir, SPEC_FILENAME), JSON.stringify({ ...doc, status: 'active' }, null, 2));
}

beforeEach(() => {
  PROJECT_ROOT = join(tmpdir(), `xbrief-ac-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  WORKSPACE_PATH = join(PROJECT_ROOT, 'workspaces', `feature-${ISSUE_ID.toLowerCase()}`);
  mkdirSync(WORKSPACE_PATH, { recursive: true });
});

afterEach(() => {
  rmSync(PROJECT_ROOT, { recursive: true, force: true });
});

describe('extractAcceptanceCriteria', () => {
  it('returns empty array when no plan exists', async () => {
    expect(await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH))).toEqual([]);
  });

  it('returns empty array when plan has no subItems', async () => {
    const doc = makePlanWithAC([{ id: 'item-1', title: 'Task 1' }]);
    writePlan(doc);
    expect(await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH))).toEqual([]);
  });

  it('extracts AC subItems with parent context', async () => {
    const doc = makePlanWithAC([{
      id: 'item-1',
      title: 'Build module',
      subItems: [
        { id: 'item-1.ac1', title: 'Function exists' },
        { id: 'item-1.ac2', title: 'Tests pass' },
      ],
    }]);
    writePlan(doc);

    const result = await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH));
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      itemId: 'item-1',
      itemTitle: 'Build module',
      subItemId: 'item-1.ac1',
      title: 'Function exists',
      status: 'pending',
    });
  });

  it('only extracts subItems with kind=acceptance_criterion', async () => {
    const doc = makePlanWithAC([{
      id: 'item-1',
      title: 'Task',
      subItems: [
        { id: 'item-1.ac1', title: 'AC item', kind: 'acceptance_criterion' },
        { id: 'item-1.note', title: 'Just a note', kind: 'note' },
      ],
    }]);
    writePlan(doc);

    const result = await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH));
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('AC item');
  });

  it('skips acceptance criteria from deferred items', async () => {
    const doc = makePlanWithAC([
      {
        id: 'active-item',
        title: 'Active task',
        subItems: [{ id: 'active-item.ac1', title: 'Active AC' }],
      },
      {
        id: 'deferred-item',
        title: 'Deferred task',
        status: 'deferred',
        metadata: { deferred: true },
        subItems: [{ id: 'deferred-item.ac1', title: 'Deferred AC' }],
      },
    ]);
    writePlan(doc);

    const result = await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH));
    expect(result).toHaveLength(1);
    expect(result[0].itemId).toBe('active-item');
  });

  it('extracts AC from multiple items', async () => {
    const doc = makePlanWithAC([
      {
        id: 'item-1',
        title: 'First task',
        subItems: [{ id: 'item-1.ac1', title: 'Criterion A' }],
      },
      {
        id: 'item-2',
        title: 'Second task',
        subItems: [{ id: 'item-2.ac1', title: 'Criterion B' }],
      },
    ]);
    writePlan(doc);

    const result = await Effect.runPromise(extractAcceptanceCriteria(WORKSPACE_PATH));
    expect(result).toHaveLength(2);
    expect(result[0].itemTitle).toBe('First task');
    expect(result[1].itemTitle).toBe('Second task');
  });
});

describe('extractACFromDocument', () => {
  it('works with an in-memory document', () => {
    const doc = makePlanWithAC([{
      id: 'item-1',
      title: 'Task',
      subItems: [{ id: 'item-1.ac1', title: 'Criterion' }],
    }]);

    const result = extractACFromDocument(doc);
    expect(result).toHaveLength(1);
    expect(result[0].subItemId).toBe('item-1.ac1');
  });

  it('skips cancelled, deferred and metadata.deferred items through the shared predicate (PAN-6512)', () => {
    const doc = makePlanWithAC([
      { id: 'live', title: 'Live', subItems: [{ id: 'live.ac1', title: 'Kept' }] },
      { id: 'cancelled', title: 'Cancelled', status: 'cancelled', subItems: [{ id: 'cancelled.ac1', title: 'Dropped' }] },
      { id: 'deferred', title: 'Deferred', status: 'deferred', subItems: [{ id: 'deferred.ac1', title: 'Dropped' }] },
      { id: 'flagged', title: 'Flagged', metadata: { deferred: true }, subItems: [{ id: 'flagged.ac1', title: 'Dropped' }] },
    ]);

    expect(extractACFromDocument(doc).map((criterion) => criterion.subItemId)).toEqual(['live.ac1']);
  });

  it('exposes a scenario reference and omits the key for legacy criteria (PAN-6512)', () => {
    const doc = makePlanWithAC([{
      id: 'checkout',
      title: 'Checkout',
      subItems: [{ id: 'checkout.ac1', title: 'Guest pays' }, { id: 'checkout.ac2', title: 'Legacy criterion' }],
    }]);
    doc.plan.items[0].subItems![0].metadata = { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays' };

    const [referencing, legacy] = extractACFromDocument(doc);
    expect(referencing.scenario).toEqual({ id: 'checkout.guest-pays', valid: true });
    expect(legacy).not.toHaveProperty('scenario');
  });
});

describe('formatAcceptanceCriteria', () => {
  it('returns empty string for no criteria', () => {
    expect(formatAcceptanceCriteria([])).toBe('');
  });

  it('formats as markdown checklist grouped by parent', () => {
    const criteria = [
      { itemId: 'a', itemTitle: 'Task A', subItemId: 'a.1', title: 'Done thing', status: 'completed' as const },
      { itemId: 'a', itemTitle: 'Task A', subItemId: 'a.2', title: 'Pending thing', status: 'pending' as const },
      { itemId: 'b', itemTitle: 'Task B', subItemId: 'b.1', title: 'Another thing', status: 'pending' as const },
    ];

    const result = formatAcceptanceCriteria(criteria);
    expect(result).toContain('### Task A');
    expect(result).toContain('- [x] Done thing');
    expect(result).toContain('- [ ] Pending thing');
    expect(result).toContain('### Task B');
    expect(result).toContain('- [ ] Another thing');
  });

  it('renders a plan with scenario references identically to the same plan without them (PAN-6512)', () => {
    const items = [{
      id: 'checkout',
      title: 'Checkout',
      subItems: [{ id: 'checkout.ac1', title: 'Guest pays', status: 'completed' }, { id: 'checkout.ac2', title: 'Refund' }],
    }];
    const withRefs = makePlanWithAC(items);
    withRefs.plan.items[0].subItems![0].metadata = {
      kind: 'acceptance_criterion',
      scenario: 'checkout.guest-pays',
      scenarioDigest: `sha256:${'c'.repeat(64)}`,
    };
    const withoutRefs = makePlanWithAC(items);

    expect(formatAcceptanceCriteria(extractACFromDocument(withRefs)))
      .toBe(formatAcceptanceCriteria(extractACFromDocument(withoutRefs)));
  });

  it('groups multiple AC under same parent', () => {
    const criteria = [
      { itemId: 'a', itemTitle: 'Task A', subItemId: 'a.1', title: 'First', status: 'pending' as const },
      { itemId: 'a', itemTitle: 'Task A', subItemId: 'a.2', title: 'Second', status: 'completed' as const },
    ];

    const result = formatAcceptanceCriteria(criteria);
    // Should only have one ### Task A heading
    const headingCount = (result.match(/### Task A/g) || []).length;
    expect(headingCount).toBe(1);
  });
});

