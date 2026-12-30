/**
 * PAN-2908 · C-VOCAB + C-SIMPLE foundations tests.
 *
 * - phases.ts: exhaustive rail projection over every PipelineState
 * - userFacingState.ts: five-state projection + signal overrides + one-button rule
 * - strings.ts: banned-words copy lint over the simple-mode catalogs
 */
import { ISSUE_WORDS, type DerivedIssueState, type IssueState } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PHASES, phaseLabel, phaseRailState, planSkippedReason, currentPhase, simpleStepIndex, type PhaseRailState } from '../simple/phases';
import { USER_FACING_STATES, userFacingState, userFacingDisplay } from '../simple/userFacingState';
import type { PipelineState } from '../issuePipelineState';
import { issueStateWords } from '../issueStateWords';
import { startProblem } from '../simple/startProblem';
import { BANNED_WORDS, findBannedWords, SIMPLE_STRINGS } from '../simple/strings';

const wordsOf = (derived?: Omit<DerivedIssueState, 'issueId'>) => issueStateWords({ derived: derived && { issueId: 'PAN-1', ...derived }, standing: null, now: Date.now() });
const WORDS = wordsOf();

const ALL_PIPELINE_STATES: PipelineState[] = [
  'planning_active',
  'planning_done_awaiting_work',
  'in_progress_work_running',
  'in_progress_work_idle',
  'in_review_reviewers_running',
  'in_review_changes_requested',
  'in_review_approved',
  'ready_to_merge',
  'merged',
  'done',
  'canceled',
  'generic',
];

describe('PHASES vocabulary (C-VOCAB)', () => {
  it('has exactly six phases in lifecycle order', () => {
    expect([...PHASES]).toEqual(['plan', 'work', 'review', 'test', 'ship', 'done']);
  });

  it('labels are the six words, nothing else', () => {
    expect(PHASES.map(phaseLabel)).toEqual(['Plan', 'Work', 'Review', 'Test', 'Ship', 'Done']);
  });

  it('every PipelineState projects onto the rail (exhaustive)', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      const rail: PhaseRailState = phaseRailState(ps);
      for (const phase of PHASES) {
        expect(['done', 'current', 'pending', 'attention']).toContain(rail[phase]);
      }
    }
  });

  it('every PipelineState projects onto a four-step index (exhaustive)', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      const i = simpleStepIndex(ps);
      // PAN-7978: no step is lit for an issue nobody started or one that was canceled.
      if (ps === 'generic' || ps === 'canceled') { expect(i).toBeNull(); continue; }
      expect(Number.isInteger(i)).toBe(true);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThanOrEqual(4);
    }
  });

  /**
   * PAN-3330 — the track used to be indexed by user-facing state, which pinned
   * every needs-you to step 1 ("Writing code"). Nothing before the work phase
   * may claim code is being written.
   */
  it('no pre-work state lands on the "Writing code" step', () => {
    const steps = SIMPLE_STRINGS.issue.steps;
    expect(steps[1]).toBe('Writing code');
    for (const ps of ['planning_active', 'planning_done_awaiting_work'] as PipelineState[]) {
      expect(simpleStepIndex(ps)).toBe(0);
    }
  });

  it('rail is monotonic: no "done" phase after a "pending" phase', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      if (ps === 'canceled' || ps === 'generic') continue;
      const rail = phaseRailState(ps);
      let seenPending = false;
      for (const phase of PHASES) {
        if (rail[phase] === 'pending') seenPending = true;
        if (seenPending) expect(rail[phase]).toBe('pending');
      }
    }
  });

  // PAN-7198: Plan reads done only when a plan exists.
  describe('a missing plan', () => {
    /** Plan, Work, Review, Test, Ship, Done by initial; `-` is pending. */
    const letters = (rail: PhaseRailState) => PHASES.map((phase) => (rail[phase] === 'pending' ? '-' : rail[phase][0])).join('');

    it('changes no rail when there is no plan fact', () => {
      expect(Object.fromEntries(ALL_PIPELINE_STATES.map((ps) => [ps, letters(phaseRailState(ps))]))).toEqual({
        planning_active: 'c-----',
        planning_done_awaiting_work: 'dc----',
        in_progress_work_running: 'dc----',
        in_progress_work_idle: 'dc----',
        in_review_reviewers_running: 'ddc---',
        in_review_changes_requested: 'dda---',
        in_review_approved: 'dddc--',
        ready_to_merge: 'ddddc-',
        merged: 'dddddc',
        done: 'dddddd',
        canceled: '------',
        generic: '------',
      });
    });

    it.each(['missing', 'unrecorded'] as const)('%s: Plan is skipped and the other phases stay as they were', (plan) => {
      expect(phaseRailState('in_progress_work_running', plan)).toMatchObject({ plan: 'skipped', work: 'current' });
      expect(phaseRailState('merged', plan)).toEqual({ ...phaseRailState('merged'), plan: 'skipped' });
      for (const ps of ['planning_active', 'canceled', 'generic'] as const) {
        expect(phaseRailState(ps, plan)).toEqual(phaseRailState(ps));
      }
    });

    it('planning: Plan is current, and Work waits unless a work agent runs', () => {
      expect(phaseRailState('in_progress_work_idle', 'planning')).toMatchObject({ plan: 'current', work: 'pending' });
      expect(phaseRailState('in_progress_work_running', 'planning')).toMatchObject({ plan: 'current', work: 'current' });
    });

    it('the reason claims no more than Overdeck knows', () => {
      expect(planSkippedReason('missing')).toBe('Started without a plan');
      expect(planSkippedReason('unrecorded')).toBe('No plan is on record for this issue');
    });
  });

  it('currentPhase finds the live step for active states', () => {
    expect(currentPhase('in_progress_work_running')).toBe('work');
    expect(currentPhase('in_review_changes_requested')).toBe('review');
    expect(currentPhase('ready_to_merge')).toBe('ship');
    expect(currentPhase('generic')).toBeNull();
  });
});

describe('userFacingState (C-SIMPLE)', () => {
  it('has exactly five states', () => {
    expect([...USER_FACING_STATES]).toEqual(['not-started', 'working', 'needs-you', 'ready', 'done']);
  });

  it('every PipelineState maps to a user-facing state (exhaustive)', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      expect(USER_FACING_STATES).toContain(userFacingState({ words: WORDS, pipelineState: ps }));
    }
  });

  it('pending input and stuck always win (needs-you)', () => {
    expect(userFacingState({ words: WORDS, pipelineState: 'in_progress_work_running', pendingInput: true })).toBe('needs-you');
    expect(userFacingState({ words: WORDS, pipelineState: 'ready_to_merge', pendingInput: true })).toBe('needs-you');
    expect(userFacingState({ words: WORDS, pipelineState: 'in_review_reviewers_running', stuck: true })).toBe('needs-you');
  });

  it('one-button rule: at most one primary action per display', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      const d = userFacingDisplay({ words: WORDS, pipelineState: ps });
      expect(Array.isArray(d.secondaryActions)).toBe(true);
      expect(d.secondaryActions.length).toBeLessThanOrEqual(2);
      // primaryAction is a single string or null by construction
      expect(d.primaryAction === null || typeof d.primaryAction === 'string').toBe(true);
    }
    expect(userFacingDisplay({ words: WORDS, pipelineState: 'ready_to_merge' }).primaryAction).toBe('Merge to main');
    expect(userFacingDisplay({ words: WORDS, pipelineState: 'generic' }).primaryAction).toBe('Plan and start…');
    expect(userFacingDisplay({ words: WORDS, pipelineState: 'generic', planned: true }).primaryAction).toBe('Start work');
  });
});

describe('simple-mode copy lint (C-SIMPLE §3.1.6)', () => {
  const flatten = (v: unknown): string[] => {
    if (typeof v === 'string') return [v];
    if (Array.isArray(v)) return v.flatMap(flatten);
    if (v && typeof v === 'object') return Object.values(v).flatMap(flatten);
    return [];
  };

  it('the string catalog contains no banned words', () => {
    for (const s of flatten(SIMPLE_STRINGS)) {
      expect(findBannedWords(s), `banned word in: "${s}"`).toEqual([]);
    }
  });

  it('the words of an issue contain no banned words (PAN-8028)', () => {
    const states: IssueState[] = ['backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready', 'merged', 'closed'];
    const ticket = { tracker: 'jira', status: 'QA' } as unknown as DerivedIssueState['ticket'];
    const words = [
      ...states.map((state) => wordsOf({ state })), wordsOf({ state: 'merged', ticket }),
      ...(['needs-you', 'stuck', 'api-error', 'work-not-started'] as const).map((attention) => wordsOf({ state: 'working', attention })),
    ];
    for (const s of [...Object.values(ISSUE_WORDS), ...words.flatMap(({ text, headline, sentence }) => [text, headline, sentence])]) {
      expect(findBannedWords(s), `banned word in: "${s}"`).toEqual([]);
    }
  });

  it('user-facing display strings contain no banned words', () => {
    for (const ps of ALL_PIPELINE_STATES) {
      const d = userFacingDisplay({ words: WORDS, pipelineState: ps });
      for (const s of [d.title, d.sentence, d.primaryAction ?? '', ...d.secondaryActions]) {
        expect(findBannedWords(s), `banned word in "${s}" (${ps})`).toEqual([]);
      }
    }
    for (const d of [
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', pendingInput: true }),
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', stuck: true }),
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', stuck: true, noAgent: true }),
      userFacingDisplay({ words: WORDS, pipelineState: 'in_review_changes_requested', noAgent: true }),
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', start: { phase: 'preparing', step: 'plan' } }),
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', start: { phase: 'preparing', step: 'work' } }),
      userFacingDisplay({ words: WORDS, pipelineState: 'generic', start: { phase: 'failed', step: 'work', problem: startProblem(null) } }),
      ...(['parked', 'vetoed', 'epic', { blockers: ['PAN-2'] }] as const).map((hold) => userFacingDisplay({ words: WORDS, pipelineState: 'generic', hold })),
    ]) {
      for (const s of [d.title, d.sentence, d.primaryAction ?? '']) {
        expect(findBannedWords(s), `banned word in "${s}"`).toEqual([]);
      }
    }
  });

  it('simple components source contains no banned words', () => {
    const dir = join(__dirname, '../../components/simple');
    if (!existsSync(dir)) return; // components land in a later slice; lint activates with them
    const files = readdirSync(dir).filter((f) => (f.endsWith('.tsx') || f.endsWith('.ts')) && !f.endsWith('.test.tsx') && !f.endsWith('.test.ts'));
    // User-facing copy only: quoted string contents + JSX text nodes. Prop and
    // identifier names (e.g. onHarnessChange) are API vocabulary, not copy.
    const extractCopy = (src: string): string[] => {
      const out: string[] = [];
      for (const m of src.matchAll(/['"`]([^'"`\n]{2,})['"`]/g)) out.push(m[1]);
      return out;
    };
    for (const f of files) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const copy of extractCopy(src)) {
        for (const re of BANNED_WORDS) {
          expect(re.test(copy), `banned word ${re.source} in components/simple/${f}: "${copy.slice(0, 60)}"`).toBe(false);
        }
      }
    }
  });
});
