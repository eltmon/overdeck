/** PAN-7575: whatever the merge gate reads of a pull request has a line that says who tells us. */
import { describe, expect, it } from 'vitest';

import { emptyPrFacts, evaluateMergeReadiness, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import { MERGE_FACTS } from '../merge-answer-inputs.js';

const HEAD = 'a'.repeat(40);
const ready: PrFacts = {
  ...emptyPrFacts('PAN-42'), forge: 'github', number: 42, exists: true, open: true, headSha: HEAD, mergeable: true, checks: 'green', testChecks: 'green',
  testJobSucceeded: true, approved: true, approvedAtHead: true, reviewDecision: 'APPROVED',
};

/** The names of the facts that the gate reads, over answers that lead it through all of its branches. */
function readBy(judge: (facts: PrFacts) => unknown): Set<string> {
  const read = new Set<string>();
  const watched = (facts: PrFacts) => new Proxy(facts, { get: (target, name) => { read.add(String(name)); return Reflect.get(target, name); } });
  const changes: Array<Partial<PrFacts>> = [
    {}, { error: 'lost' }, { exists: false }, { merged: true }, { closed: true }, { draft: true }, { changesRequested: true }, { approvedAtHead: false },
    { approvedAtHead: undefined }, { checks: 'red' }, { checks: 'pending', pendingChecks: 2 }, { checks: 'none' }, { checks: 'none', ciNone: true }, { testJobSucceeded: false },
    { testJobSucceeded: false, testChecks: 'none' }, { uatVerdict: { status: 'failed', sha: HEAD } as never }, { mergeable: false, mergeableState: 'conflicting' }, { mergeable: null },
    { forge: 'gitlab' }, { forge: 'gitlab', approved: false },
  ];
  for (const change of changes) judge(watched({ ...ready, ...change }));
  return read;
}
const withoutLine = (read: Set<string>): string[] => [...read].filter((name) => !(name in MERGE_FACTS)).sort();

describe('the inputs of the answer whether a pull request may merge', () => {
  const policies = [{ requireApprovalAtHead: true, ciTestsRequired: true, uatRequired: true }, { requireApproval: false }, {}];

  it('each fact that the gate reads has a line', () => {
    const read = readBy((facts) => policies.map((policy) => evaluateMergeReadiness(facts, policy)));
    expect([...read]).toEqual(expect.arrayContaining(['approvedAtHead', 'uatVerdict', 'mergeable', 'checks', 'testJobSucceeded', 'draft']));
    expect(withoutLine(read)).toEqual([]);
  });

  it('one without a line is named', () => {
    expect(withoutLine(readBy((facts) => (facts as PrFacts & { heldByMoon?: boolean }).heldByMoon))).toEqual(['heldByMoon']);
  });

  it('only what stands on the pull request needs a look', () => {
    expect(Object.entries(MERGE_FACTS).filter(([, { look }]) => look).map(([name]) => name).sort())
      .toEqual(['approved', 'approvedAt', 'approvedAtHead', 'changesRequested', 'error', 'reviewDecision', 'uatVerdict', 'verdictUnknown']);
  });
});
