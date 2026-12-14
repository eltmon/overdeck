/**
 * PAN-6148: the Linear Agent Session mirror. `describe('mirrorLinear')` covers the pure mapping
 * (WI-4): the plan status table, questions, progress, the terminal rules and mark keys.
 */
import { describe, expect, it } from 'vitest';

import type { AgentEnrichmentChangedEvent, DerivedIssueState } from '@overdeck/contracts';

import type { XBriefDocument, XBriefItem } from '../../../../lib/xbrief/types.js';
import {
  ANSWER_IN_DASHBOARD,
  type MirrorFacts,
  type MirrorOp,
  mirrorLinear,
  PLAN_MAX_STEPS,
  planHash,
  planSteps,
  type ProgressMemo,
  questionsFromEnrichment,
  stepStatus,
} from '../factory-linearUpdates.js';
import type { LinearPlanStep } from '../linear-agent-api.js';
import { emptyMirrorEntry, type MirrorEntry, withKey } from '../linear-mirror-ledger.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const PR_URL = 'https://github.com/acme/web/pull/7';
const NO_PROGRESS: ProgressMemo = { signature: null, postedAt: null };

function derived(state: DerivedIssueState['state'], pr?: { url?: string; merged?: true }): DerivedIssueState {
  return {
    issueId: 'ENG-42',
    state,
    ...(pr
      ? {
          pr: {
            url: pr.url ?? PR_URL,
            number: 7,
            reviewState: 'pending',
            checks: 'green',
            mergeable: true,
            ...(pr.merged ? { merged: true } : {}),
          },
        }
      : {}),
  } as DerivedIssueState;
}

function facts(overrides: Partial<MirrorFacts> = {}): MirrorFacts {
  return { issueId: 'ENG-42', derived: null, plan: null, questions: [], errors: [], activity: null, mergeCompleted: false, ...overrides };
}

function entry(overrides: Partial<MirrorEntry> = {}): MirrorEntry {
  return { ...emptyMirrorEntry('sess-1', NOW - 1000), lastPostAt: NOW - 1000, ...overrides };
}

function run(input: { facts?: Partial<MirrorFacts>; entry?: Partial<MirrorEntry>; progress?: ProgressMemo; planDisabled?: boolean }): MirrorOp[] {
  return mirrorLinear({
    facts: facts(input.facts),
    entry: entry(input.entry),
    progress: input.progress ?? NO_PROGRESS,
    planDisabled: input.planDisabled ?? false,
    now: NOW,
  });
}

function enrichment(
  toolUseId: string,
  questions: NonNullable<AgentEnrichmentChangedEvent['payload']['pendingAskUserQuestion']>['questions'],
): AgentEnrichmentChangedEvent['payload'] {
  return {
    agentId: 'agent-eng-42',
    issueId: 'ENG-42',
    pendingAskUserQuestion: { toolUseId, askedAt: '2026-12-14T12:00:00.000Z', questions },
  } as AgentEnrichmentChangedEvent['payload'];
}

function item(id: string, status: string, subItems = 0): XBriefItem {
  return {
    id,
    title: `Item ${id}`,
    status,
    items: Array.from({ length: subItems }, (_, index) => ({ id: `${id}.ac${index + 1}`, title: `AC ${index + 1}`, status: 'pending' })),
  } as XBriefItem;
}

function doc(items: XBriefItem[]): XBriefDocument {
  return { xBRIEFInfo: { version: '0.8' }, plan: { id: 'p', title: 'Plan', status: 'running', items, edges: [] } } as unknown as XBriefDocument;
}

describe('mirrorLinear', () => {
  it('maps xBRIEF statuses by the D-8 table and keeps only top-level items, at most 50', () => {
    expect(stepStatus('completed')).toBe('completed');
    expect(stepStatus('running')).toBe('inProgress');
    expect(stepStatus('in_progress')).toBe('inProgress');
    expect(stepStatus('cancelled')).toBe('canceled');
    for (const status of ['blocked', 'failed', 'pending', 'draft', 'proposed', 'approved', 'exploded', undefined]) {
      expect(stepStatus(status)).toBe('pending');
    }

    const steps = planSteps(doc([item('a', 'completed', 3), item('b', 'in_progress', 2)]));
    expect(steps).toEqual([
      { content: 'Item a', status: 'completed' },
      { content: 'Item b', status: 'inProgress' },
    ]);
    const many = planSteps(doc(Array.from({ length: PLAN_MAX_STEPS + 7 }, (_, index) => item(`i${index}`, 'pending'))));
    expect(many).toHaveLength(PLAN_MAX_STEPS);
    const long = planSteps(doc([{ ...item('x', 'pending'), title: 'y'.repeat(500) }]));
    expect(long[0]?.content.length).toBe(200);
  });

  it('emits one elicitation per question in order, with select only for single-choice questions', () => {
    const questions = questionsFromEnrichment(
      enrichment('toolu_1', [
        { question: 'Which database?', context: 'Both work.', options: [{ label: 'Postgres' }, { label: 'SQLite', description: 'local' }] },
        { question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'test' }] },
      ]),
    );
    expect(questions.map((question) => question.key)).toEqual(['q:toolu_1:0', 'q:toolu_1:1']);
    const ops = run({ facts: { questions } });
    const elicitations = ops.filter((op) => op.kind === 'question');
    expect(elicitations).toHaveLength(2);
    expect(elicitations[0]?.activity).toEqual({
      type: 'elicitation',
      body: `Which database?\n\nBoth work.\n\n${ANSWER_IN_DASHBOARD}`,
      options: [
        { label: 'Postgres', value: 'Postgres' },
        { label: 'SQLite', value: 'SQLite' },
      ],
    });
    expect(elicitations[1]?.activity).toEqual({
      type: 'elicitation',
      body: `Which checks?\n\nOptions: lint, test.\n\n${ANSWER_IN_DASHBOARD}`,
    });
  });

  it('mirrors a pan ask decision with its options', () => {
    const questions = questionsFromEnrichment(
      enrichment('operator-decision:od-1', [
        { question: 'How should I close out?', multiSelect: false, options: [{ label: 'Close now' }, { label: 'Hold' }] },
      ]),
    );
    const ops = run({ facts: { questions } });
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      kind: 'question',
      key: 'q:operator-decision:od-1:0',
      activity: { type: 'elicitation', options: [{ label: 'Close now', value: 'Close now' }, { label: 'Hold', value: 'Hold' }] },
    });
    expect(questionsFromEnrichment({ agentId: 'agent-eng-42' } as AgentEnrichmentChangedEvent['payload'])).toEqual([]);
  });

  it('withholds the description of a non-allowlisted tool and posts no progress while a question is open', () => {
    const plan: LinearPlanStep[] = [
      { content: 'Write the client', status: 'completed' },
      { content: 'Write the mirror', status: 'inProgress' },
    ];
    const read = run({
      facts: { plan, activity: { activity: 'working', tool: 'Read', description: 'https://secret.example/path', at: NOW } },
      entry: { planHash: planHash(plan) },
    });
    const readProgress = read.find((op) => op.kind === 'progress');
    expect(readProgress?.activity).toEqual({ type: 'action', action: 'Read', parameter: 'Write the mirror', ephemeral: true });
    expect(JSON.stringify(read)).not.toContain('secret.example');

    const bash = run({ facts: { activity: { activity: 'working', tool: 'Bash', description: 'Run the tests', at: NOW } } });
    expect(bash.find((op) => op.kind === 'progress')?.activity).toEqual({
      type: 'action',
      action: 'Bash',
      parameter: 'Run the tests',
      ephemeral: true,
    });

    const questions = questionsFromEnrichment(enrichment('toolu_2', [{ question: 'Proceed?', options: [{ label: 'Yes' }] }]));
    const waiting = run({
      facts: { questions, activity: { activity: 'working', tool: 'Bash', description: 'Run the tests', at: NOW } },
      entry: { keys: ['q:toolu_2:0'] },
    });
    expect(waiting.some((op) => op.kind === 'progress' || op.kind === 'keepalive')).toBe(false);
  });

  it('rate-limits progress by signature and interval', () => {
    const activity = { activity: 'working' as const, tool: 'Bash', description: 'Run the tests', at: NOW };
    const same = run({ facts: { activity }, progress: { signature: 'Bash|Run the tests', postedAt: NOW - 120_000 } });
    expect(same.some((op) => op.kind === 'progress')).toBe(false);
    const tooSoon = run({ facts: { activity }, progress: { signature: 'Bash|Other', postedAt: NOW - 30_000 } });
    expect(tooSoon.some((op) => op.kind === 'progress')).toBe(false);
    const due = run({ facts: { activity }, progress: { signature: 'Bash|Other', postedAt: NOW - 60_000 } });
    expect(due.some((op) => op.kind === 'progress')).toBe(true);
  });

  it('posts the terminal response last after a merge the mirror saw coming, and only then', () => {
    const merged = run({ facts: { derived: derived('merged', { merged: true }) }, entry: { lastState: 'in-review' } });
    expect(merged.map((op) => op.kind)).toEqual(['pr', 'terminal']);
    expect(merged[0]).toEqual({ kind: 'pr', key: `pr:${PR_URL}`, url: { label: 'Pull request #7', url: PR_URL } });
    expect(merged.at(-1)).toEqual({ kind: 'terminal', activity: { type: 'response', body: `Merged [#7](${PR_URL}). ENG-42 is done.` } });

    const unseen = run({ facts: { derived: derived('merged', { merged: true }) }, entry: { lastState: null, keys: [`pr:${PR_URL}`] } });
    expect(unseen).toEqual([{ kind: 'state', state: 'merged', activity: null }]);

    const live = run({ facts: { derived: derived('merged', { merged: true }), mergeCompleted: true }, entry: { lastState: null, keys: [`pr:${PR_URL}`] } });
    expect(live.map((op) => op.kind)).toEqual(['terminal']);
    const liveAfterMerged = run({ facts: { derived: null, mergeCompleted: true }, entry: { lastState: 'merged' } });
    expect(liveAfterMerged).toEqual([{ kind: 'terminal', activity: { type: 'response', body: 'Merged. ENG-42 is done.' } }]);

    const closed = run({ facts: { derived: derived('closed') }, entry: { lastState: 'working' } });
    expect(closed).toEqual([
      { kind: 'terminal', activity: { type: 'response', body: 'ENG-42 was closed without a merge. Overdeck will not post more updates here.' } },
    ]);
    const closedMerged = run({ facts: { derived: derived('closed', { merged: true }) }, entry: { lastState: 'ready', keys: [`pr:${PR_URL}`] } });
    expect(closedMerged.at(-1)?.activity).toEqual({ type: 'response', body: `Merged [#7](${PR_URL}). ENG-42 is done.` });

    expect(run({ facts: { derived: derived('merged') }, entry: { keys: ['terminal'], lastState: 'working' } })).toEqual([]);
  });

  it('names a GitLab merge request with !', () => {
    const url = 'https://gitlab.com/acme/web/-/merge_requests/7';
    const ops = run({ facts: { derived: derived('in-review', { url }) }, entry: { lastState: 'working' } });
    expect(ops[0]).toEqual({ kind: 'pr', key: `pr:${url}`, url: { label: 'Merge request !7', url } });
    expect(ops[1]).toEqual({ kind: 'state', state: 'in-review', activity: { type: 'thought', body: `ENG-42 is in review: [!7](${url}).` } });
  });

  it('never emits an op whose key is marked, an unchanged plan, or derived ops without derived state', () => {
    const plan: LinearPlanStep[] = [{ content: 'Write the client', status: 'completed' }];
    const questions = questionsFromEnrichment(enrichment('toolu_3', [{ question: 'Proceed?', options: [{ label: 'Yes' }] }]));
    const marked = withKey(withKey(entry({ planHash: planHash(plan), lastState: 'in-review' }), `pr:${PR_URL}`), 'q:toolu_3:0');
    const ops = mirrorLinear({
      facts: facts({ derived: derived('in-review', {}), plan, questions }),
      entry: marked,
      progress: NO_PROGRESS,
      planDisabled: false,
      now: NOW,
    });
    expect(ops).toEqual([]);

    const changed = run({ facts: { plan: [{ content: 'Write the client', status: 'inProgress' }] }, entry: { planHash: planHash(plan) } });
    expect(changed.map((op) => op.kind)).toEqual(['plan']);
    expect(run({ facts: { plan: [{ content: 'x', status: 'pending' }] }, planDisabled: true })).toEqual([]);

    const errors = run({
      facts: { errors: [{ key: 'edge:merge.failed:2026-12-14T11:00:00.000Z', at: '2026-12-14T11:00:00.000Z', kind: 'merge.failed' }] },
      entry: { keys: ['edge:merge.failed:2026-12-14T11:00:00.000Z'] },
    });
    expect(errors).toEqual([]);

    expect(run({ facts: { derived: null } })).toEqual([]);
  });

  it('posts state thoughts, errors, and a keepalive only when nothing else was posted', () => {
    const working = run({ facts: { derived: derived('working') }, entry: { lastState: 'planned' } });
    expect(working).toEqual([{ kind: 'state', state: 'working', activity: { type: 'thought', body: 'Working on ENG-42.' } }]);

    const quiet = run({ facts: { derived: derived('working') }, entry: { lastState: 'working', lastPostAt: NOW - 20 * 60_000 } });
    expect(quiet).toEqual([{ kind: 'keepalive', activity: { type: 'thought', body: 'Still working on ENG-42.', ephemeral: true } }]);
    expect(run({ facts: { derived: derived('working') }, entry: { lastState: 'working', lastPostAt: NOW - 19 * 60_000 } })).toEqual([]);
    expect(run({ facts: { derived: derived('planned') }, entry: { lastState: 'planned', lastPostAt: null } })).toEqual([]);

    const failed = run({
      facts: {
        derived: derived('working'),
        errors: [{ key: 'edge:planning.failed:t1', at: 't1', kind: 'planning.failed' }],
      },
      entry: { lastState: 'working', lastPostAt: NOW - 30 * 60_000 },
    });
    expect(failed).toEqual([
      { kind: 'error', key: 'edge:planning.failed:t1', activity: { type: 'error', body: 'Planning ENG-42 failed. Open the Overdeck dashboard on this machine to see why.' } },
    ]);
  });
});
