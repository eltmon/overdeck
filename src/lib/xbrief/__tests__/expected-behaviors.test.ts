/** PAN-7863: the record of expected behaviors, its states and its lint rules. */
import { describe, expect, it } from 'vitest';
import { behaviorRows, formatExpectedBehaviors, lintExpectedBehaviors, mergeCriticBehaviors, readExpectedBehaviors } from '../expected-behaviors.js';
import { assertPlanQuality, PlanQualityLintError } from '../quality-lint.js';
import type { ExpectedBehavior, XBriefDocument, XBriefItem } from '../types.js';

function item(id: string, overrides: Partial<XBriefItem> = {}): XBriefItem {
  return {
    id,
    title: `Item ${id}`,
    status: 'pending',
    items: [
      { id: `${id}.ac1`, title: 'Given an event then it starts a run', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
      { id: `${id}.ac2`, title: 'Given a repeat then it returns the first run', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
      { id: `${id}.note`, title: 'A note', status: 'pending' },
    ],
    ...overrides,
  };
}

function doc(expectedBehaviors: unknown, items: XBriefItem[] = [item('intake')]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
    plan: { id: 'pan-1', title: 'Plan', status: 'proposed', metadata: { expectedBehaviors }, items, edges: [] },
  };
}

function behavior(overrides: Partial<ExpectedBehavior> = {}): ExpectedBehavior {
  return {
    id: 'distinct-event',
    expected: 'A different event starts its own run',
    basis: 'explicit',
    source: { type: 'request', quote: 'each new event' },
    foundBy: 'planner',
    ...overrides,
  };
}

const rules = (document: XBriefDocument) => lintExpectedBehaviors(document).map(problem => problem.rule);

describe('behaviorRows', () => {
  it('names the item or the criterion that covers an entry, and the added mark', () => {
    const rows = behaviorRows(doc([
      behavior({ id: 'by-item', decision: { type: 'covered', item: 'intake' } }),
      behavior({ id: 'by-criterion', decision: { type: 'covered', item: 'intake', criterion: 'intake.ac2', added: true } }),
    ]));
    expect(rows[0]).toMatchObject({ state: 'covered', owner: { item: 'intake', itemTitle: 'Item intake' } });
    expect(rows[0]!.owner).not.toHaveProperty('criterion');
    expect(rows[1]).toMatchObject({
      state: 'covered',
      added: true,
      owner: { item: 'intake', criterion: 'intake.ac2', criterionTitle: 'Given a repeat then it returns the first run' },
    });
  });

  it('shows an excluded entry with its reason and an undecided one as open', () => {
    const rows = behaviorRows(doc([
      behavior({ id: 'out', decision: { type: 'excluded', reason: 'Closed issues send no events' } }),
      behavior({ id: 'risk', basis: 'inferred' }),
    ]));
    expect(rows.map(row => [row.id, row.state, row.owner, row.reason])).toEqual([
      ['out', 'excluded', null, 'Closed issues send no events'],
      ['risk', 'open', null, undefined],
    ]);
  });

  it.each([
    ['a cancelled item', [item('intake', { status: 'cancelled' })], { item: 'intake' }],
    ['a deferred item', [item('intake', { metadata: { deferred: true } })], { item: 'intake' }],
    ['a cancelled criterion', [item('intake', { items: [{ id: 'intake.ac1', title: 'x', status: 'cancelled', metadata: { kind: 'acceptance_criterion' } }] })], { item: 'intake', criterion: 'intake.ac1' }],
    ['a child that is no criterion', [item('intake')], { item: 'intake', criterion: 'intake.note' }],
    ['a criterion of another item', [item('intake'), item('other')], { item: 'intake', criterion: 'other.ac1' }],
    ['a missing item', [item('intake')], { item: 'gone' }],
  ])('does not count a link to %s', (_name, items, link) => {
    const document = doc([behavior({ decision: { type: 'covered', ...link } })], items);
    expect(behaviorRows(document)[0]).toMatchObject({ state: 'open', owner: null });
    const problems = lintExpectedBehaviors(document);
    expect(problems.map(problem => problem.rule)).toEqual(['behavior-link-unknown']);
    expect(problems[0]!.message).toContain('distinct-event');
  });

  it('covers an undecided scenario entry with the active criterion that names the scenario', () => {
    const proving = item('checkout', { items: [{ id: 'checkout.ac1', title: 'x', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays' } }] });
    const entry = behavior({ source: { type: 'scenario', id: 'checkout.guest-pays' } });
    expect(behaviorRows(doc([entry], [proving]))[0]).toMatchObject({ state: 'covered', owner: { item: 'checkout', criterion: 'checkout.ac1' } });
    expect(rules(doc([entry], [proving]))).toEqual([]);
    expect(behaviorRows(doc([entry], [{ ...proving, status: 'cancelled' }]))[0]!.state).toBe('open');
    expect(rules(doc([entry], [{ ...proving, status: 'cancelled' }]))).toEqual(['behavior-undecided']);
  });
});

describe('lintExpectedBehaviors', () => {
  it('has nothing to say about a plan without the field', () => {
    const document = doc(undefined);
    delete document.plan.metadata;
    expect(lintExpectedBehaviors(document)).toEqual([]);
    expect(behaviorRows(document)).toEqual([]);
  });

  it('refuses an open explicit entry and accepts an open inferred one', () => {
    const problems = lintExpectedBehaviors(doc([behavior(), behavior({ id: 'risk', basis: 'inferred' })]));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ rule: 'behavior-undecided' });
    expect(problems[0]!.message).toContain('distinct-event');
  });

  it('refuses an exclusion without a reason, a repeated ID, and an added mark without a criterion', () => {
    const problems = lintExpectedBehaviors(doc([
      behavior({ id: 'no-reason', decision: { type: 'excluded', reason: '  ' } }),
      { ...behavior({ id: 'reason-missing' }), decision: { type: 'excluded' } },
      behavior({ id: 'twice', basis: 'inferred' }),
      behavior({ id: 'twice', basis: 'inferred' }),
      behavior({ id: 'added-item', decision: { type: 'covered', item: 'intake', added: true } }),
    ]));
    expect(problems.map(problem => problem.rule)).toEqual([
      'behavior-exclusion-reason', 'behavior-exclusion-reason', 'behavior-duplicate', 'behavior-link-unknown',
    ]);
    for (const [index, id] of ['no-reason', 'reason-missing', 'twice', 'added-item'].entries()) {
      expect(problems[index]!.message).toContain(id);
    }
  });

  it.each([
    ['no array', { a: 1 }],
    ['null', null],
    ['an entry that is no object', ['text']],
    ['a bad ID', [{ ...behavior(), id: 'Not An Id' }]],
    ['an empty result', [{ ...behavior(), expected: ' ' }]],
    ['an unknown basis', [{ ...behavior(), basis: 'maybe' }]],
    ['no finder', [{ ...behavior(), foundBy: undefined }]],
    ['a source without a quote', [{ ...behavior(), source: { type: 'request' } }]],
    ['a null decision', [{ ...behavior(), decision: null }]],
    ['a decision without an item', [{ ...behavior(), decision: { type: 'covered' } }]],
  ])('reports %s as invalid and never throws', (_name, value) => {
    const document = doc(value);
    expect(readExpectedBehaviors(document).behaviors).toEqual([]);
    expect(rules(document)).toEqual(['behavior-invalid']);
  });

  it('makes the server door reject the same plan', () => {
    const document = doc([behavior({ decision: { type: 'covered', item: 'gone' } })]);
    try {
      assertPlanQuality(document);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PlanQualityLintError);
      expect((error as PlanQualityLintError).issues).toContainEqual(expect.objectContaining({ rule: 'behavior-link-unknown', severity: 'error' }));
    }
  });
});

describe('formatExpectedBehaviors', () => {
  it('prints the counts, then result, source and answer for each entry', () => {
    const lines = formatExpectedBehaviors(behaviorRows(doc([
      behavior({ id: 'linked', decision: { type: 'covered', item: 'intake', criterion: 'intake.ac1', added: true } }),
      behavior({ id: 'out', decision: { type: 'excluded', reason: 'Not now' } }),
      behavior({ id: 'risk', basis: 'inferred', foundBy: 'critic', expected: 'Line one\nline two\u001b[31m' }),
    ])));
    expect(lines).toEqual([
      'Expected behavior: 3 (1 covered, 1 excluded, 1 open)',
      '    linked: A different event starts its own run',
      '      request "each new event"; explicit; found by planner; owner: intake.ac1 (Given an event then it starts a run), criterion added for this',
      '    out: A different event starts its own run',
      '      request "each new event"; explicit; found by planner; excluded: Not now',
      '  ! risk: Line one line two [31m',
      '      request "each new event"; inferred; found by critic; owner: none',
    ]);
  });
});

describe('mergeCriticBehaviors', () => {
  const covered = { type: 'covered' as const, item: 'intake', criterion: 'intake.ac1' };
  const found = (overrides: Partial<ExpectedBehavior> = {}) => behavior({ foundBy: 'critic', ...overrides });

  it('adds a new entry, names it when nobody decided it, and leaves the given plan alone', () => {
    const plan = doc(undefined);
    const merged = mergeCriticBehaviors(plan, [found(), found({ id: 'repeat', expected: 'A repeat starts no run', decision: covered })]);
    expect(merged.added.map(({ id }) => id)).toEqual(['distinct-event', 'repeat']);
    expect(merged.newlyOpen.map(({ id }) => id)).toEqual(['distinct-event']);
    expect(readExpectedBehaviors(merged.doc).behaviors).toHaveLength(2);
    expect(readExpectedBehaviors(plan).behaviors).toEqual([]);
  });

  it.each([
    ['the same ID', { expected: 'Other words' }],
    ['the same text', { id: 'other-id', expected: 'a different  event STARTS its own run' }],
  ])('keeps the planner\'s decision for an entry with %s', (_name, overrides) => {
    const plan = doc([behavior({ decision: { type: 'excluded', reason: 'Out of scope' } })]);
    const merged = mergeCriticBehaviors(plan, [found({ ...overrides, decision: covered })]);
    expect(merged).toEqual({ doc: plan, added: [], newlyOpen: [] });
    expect(merged.doc).toBe(plan);
  });

  it('gives the critic\'s decision to an entry that is still open', () => {
    const merged = mergeCriticBehaviors(doc([behavior({ basis: 'inferred' })]), [found({ decision: covered })]);
    expect(readExpectedBehaviors(merged.doc).behaviors).toEqual([behavior({ basis: 'inferred', decision: covered })]);
    expect(merged).toMatchObject({ added: [], newlyOpen: [] });
  });

  it('adds an entry as open when its link no longer holds', () => {
    const merged = mergeCriticBehaviors(doc(undefined, [item('intake', { status: 'cancelled' })]), [found({ decision: covered })]);
    expect(merged.added[0]).not.toHaveProperty('decision');
    expect(merged.newlyOpen).toHaveLength(1);
  });

  it('keeps malformed entries for the lint to report', () => {
    const merged = mergeCriticBehaviors(doc([{ id: 'broken' }]), [found()]);
    expect(rules(merged.doc)).toContain('behavior-invalid');
  });
});
