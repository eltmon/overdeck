/**
 * PAN-7594: the lib and the Activity feed read the same journal entries and give the same open question.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActivityFeedFold, feedQuestionText } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');
const { readOpenOperatorDecision } = await import('../operator-decision.js');

type Step = [type: Parameters<typeof appendPipelineEntry>[1]['type'], data?: Record<string, unknown>];

const ask = (questionId: string): Step => [
  'operator.decision-requested',
  { questionId, agentId: 'agent-pan-1', question: `Question ${questionId}`, options: ['Yes', 'No'] },
];
const answer = (questionId: string): Step => ['operator.decision-answered', { questionId }];
const withdraw = (questionId: string): Step => ['operator.decision-withdrawn', { questionId }];

/** Each journal and the id of the question that is open after it. */
const journals: Array<[name: string, steps: Step[], open: string | null]> = [
  ['an open question', [ask('a')], 'a'],
  ['an answered question', [ask('a'), answer('a')], null],
  ['a withdrawn question', [ask('a'), withdraw('a')], null],
  ['an answer to another id', [ask('a'), answer('b')], 'a'],
  ['a verification from working', [['handoff.started'], ask('a'), ['verification.started']], null],
  ['a verification while in review', [['review.requested'], ask('a'), ['verification.started']], null],
  ['a newer question', [ask('a'), ask('b')], 'b'],
  ['a newer question, withdrawn', [ask('a'), ask('b'), withdraw('b')], null],
  ['a refused merge, a question, a merge', [['merge.failed'], ask('a'), ['merge.completed']], null],
  [
    'the same on an issue that merged before',
    [['merge.completed'], ['merge.failed'], ask('a'), ['merge.completed']],
    null,
  ],
  ['a question about something else, then a merge', [ask('a'), ['merge.completed']], 'a'],
  [
    'the journal of PAN-7428',
    [['review.requested'], ['verification.started'], ['review.verdict', { verdict: 'APPROVED' }], ask('a'), ['verification.started']],
    null,
  ],
  [
    'a request without options',
    [['operator.decision-requested', { questionId: 'a', question: 'Question a' }]],
    null,
  ],
];

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'operator-decision-parity-'));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('the lib and the Activity feed', () => {
  it.each(journals)('agree on %s', (_name, steps, open) => {
    for (const [type, data] of steps) appendPipelineEntry(workspace, { type, issueId: 'PAN-1', ...(data ? { data } : {}) });
    const fold = createActivityFeedFold();
    for (const entry of readPipelineJournal(workspace)) {
      fold.apply({ type: 'pipeline.journal', timestamp: entry.at, payload: { issueId: entry.issueId, entry } });
    }

    const lib = readOpenOperatorDecision(workspace);
    const row = fold.row('issue:PAN-1');

    expect(lib?.questionId ?? null).toBe(open);
    if (lib) {
      expect(row).toMatchObject({ needsYou: true, stage: 'needs-you', summary: feedQuestionText(lib.question), at: lib.askedAt });
    } else {
      expect(row?.kind === 'issue' && row.needsYou).toBeFalsy();
    }
  });
});
