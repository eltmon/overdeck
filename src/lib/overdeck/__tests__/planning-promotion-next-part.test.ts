/** PAN-8466: the plan of a next part replaces the old one, and never takes the ID of a merged item. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn(), emitFinalFailure: vi.fn(async () => true) }));
vi.mock('../../../dashboard/server/routes/agents.js', () => ({ invalidateAgentsCache: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: vi.fn() }) }));

import { appendPipelineEntry } from '../../cloister/pipeline-journal.js';
import { readItemStatuses, setItemStatus } from '../../xbrief/continue-state.js';
import { PlanQualityLintError } from '../../xbrief/quality-lint.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import { completePlanningArtifacts } from '../planning-promotion.js';

const ISSUE_ID = 'PAN-1';
let root: string;
let workspacePath: string;

function planOf(...itemIds: string[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-05-16T00:00:00.000Z' },
    plan: {
      id: ISSUE_ID, title: 'Two halves', status: 'draft',
      metadata: { docsJustification: 'Fixture; documentation coverage is exercised in the quality-lint suite' },
      items: itemIds.map((id) => ({
        id, title: `Build ${id}`, status: 'pending',
        narrative: { Action: `Write the module ${id} into the project source directory` },
        metadata: { requiresInspection: false, files_scope: [`.pan/${id}.json`], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [
          { id: `${id}.ac1`, title: `The source directory stores the module ${id}`, status: 'pending', metadata: { kind: 'acceptance_criterion' } },
          { id: `${id}.ac2`, title: `The module ${id} returns its own name`, status: 'pending', metadata: { kind: 'acceptance_criterion' } },
        ],
      })),
      edges: [],
    },
  } as unknown as XBriefDocument;
}

/** Writes the draft as the planner does, and promotes it. */
function finalize(...itemIds: string[]) {
  writeFileSync(join(workspacePath, '.overdeck', 'spec.vbrief.json'), JSON.stringify(planOf(...itemIds), null, 2));
  return completePlanningArtifacts({ projectPath: root, workspacePath, issueId: ISSUE_ID });
}

const itemsOf = (path: string): string[] => (JSON.parse(readFileSync(path, 'utf-8')) as XBriefDocument).plan.items.map(({ id }) => id);
const requestNext = () => appendPipelineEntry(workspacePath, {
  type: 'part.next-requested', issueId: ISSUE_ID, data: { part: 2, mergedPart: 1, mergedPr: 8420, mergedPrUrl: '', closedItems: ['one', 'two'] },
});

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-8466-promotion-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  workspacePath = join(root, 'workspaces', 'feature-pan-1');
  mkdirSync(join(workspacePath, '.overdeck'), { recursive: true });
  mkdirSync(join(workspacePath, '.pan'), { recursive: true });
  await finalize('one', 'two');
  for (const id of ['one', 'one.ac1', 'one.ac2', 'two', 'two.ac1', 'two.ac2']) setItemStatus(workspacePath, ISSUE_ID, id, 'completed');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('completePlanningArtifacts for a next part (PAN-8466)', () => {
  it('refuses the ID of a merged item and keeps the old spec', async () => {
    const { proposed } = await finalize('one', 'two');
    const before = readFileSync(proposed.path, 'utf-8');
    requestNext();

    const failure = await finalize('three', 'two').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlanQualityLintError);
    expect((failure as PlanQualityLintError).issues).toEqual([{
      itemId: 'two', rule: 'merged-item-reused', severity: 'error',
      message: 'Item two was merged with part 1 (#8420). Give the new item its own ID.',
    }]);
    expect(readFileSync(proposed.path, 'utf-8')).toBe(before);
  });

  it('replaces the spec with new items, and the merged ones stay completed', async () => {
    requestNext();
    const { proposed } = await finalize('three', 'four');
    expect(itemsOf(proposed.path)).toEqual(['three', 'four']);
    expect(readItemStatuses(workspacePath, ISSUE_ID)).toEqual({
      one: 'completed', 'one.ac1': 'completed', 'one.ac2': 'completed', two: 'completed', 'two.ac1': 'completed', 'two.ac2': 'completed',
    });
  });

  it('accepts the same IDs without a request, as before', async () => {
    const { proposed } = await finalize('two', 'three');
    expect(itemsOf(proposed.path)).toEqual(['two', 'three']);
  });
});
