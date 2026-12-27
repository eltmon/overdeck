import type { DerivedIssueState } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { openCandidates } from '../../../../src/lib/orders/candidates.js';
import type { OrderIssueState } from '../../../../src/lib/orders/types.js';

const row = (issue: string, facts: Partial<OrderIssueState> = {}): OrderIssueState => ({ issue, open: true, parked: false, ...facts });

/** The suggested IDs among `issues`. GitHub (PAN) is polled in full, Linear (LIN) in part. */
function suggested(issues: string[], rows: OrderIssueState[], states: DerivedIssueState[] = []): string[] {
  return openCandidates(issues.map((issue) => ({ issue })), {
    rows: new Map(rows.map((entry) => [entry.issue, entry])),
    states: new Map(states.map((entry) => [entry.issueId, entry])),
    fullyPolled: (issue) => issue.startsWith('PAN-'),
  }).map((node) => node.issue);
}

describe('openCandidates (PAN-7627)', () => {
  it.each([
    ['closed', { open: false }],
    ['parked', { parked: true }],
    ['merged by its label', { mergedLabel: true as const }],
  ])('leaves out an issue whose row is %s', (_name, facts) => {
    expect(suggested(['PAN-1'], [row('PAN-1', facts)])).toEqual([]);
  });

  it('leaves out a GitHub issue without a row, because the poll holds every open one', () => {
    expect(suggested(['PAN-1'], [])).toEqual([]);
  });

  it('keeps a Linear issue without a row, unless its derived state says no', () => {
    expect(suggested(['LIN-1'], [])).toEqual(['LIN-1']);
    expect(suggested(['LIN-1'], [], [{ issueId: 'LIN-1', state: 'merged' }])).toEqual([]);
  });

  it.each(['closed', 'merged', 'parked', 'working', 'in-review', 'changes-requested', 'ready'] as const)(
    'leaves out an issue whose derived state is %s',
    (state) => {
      expect(suggested(['PAN-1'], [row('PAN-1')], [{ issueId: 'PAN-1', state }])).toEqual([]);
    },
  );

  it.each(['planned', 'backlog'] as const)('keeps a %s issue only while nobody plans or builds it', (state) => {
    const rows = [row('PAN-1')];
    expect(suggested(['PAN-1'], rows, [{ issueId: 'PAN-1', state }])).toEqual(['PAN-1']);
    expect(suggested(['PAN-1'], rows, [{ issueId: 'PAN-1', state, agentLive: true }])).toEqual([]);
    const pr = { number: 7 } as DerivedIssueState['pr'];
    expect(suggested(['PAN-1'], rows, [{ issueId: 'PAN-1', state, pr }])).toEqual([]);
  });

  it('keeps an open issue without a derived state', () => {
    expect(suggested(['PAN-1'], [row('PAN-1')])).toEqual(['PAN-1']);
  });

  it('numbers what is left without gaps, keeps the order and the raw rank, and matches IDs in any case', () => {
    const nodes = [{ issue: 'pan-1', rank: 4 }, { issue: 'PAN-2', rank: 9 }, { issue: 'PAN-3', rank: 14 }];
    expect(openCandidates(nodes, {
      rows: new Map([['PAN-1', row('PAN-1')], ['PAN-2', row('PAN-2', { open: false })], ['PAN-3', row('PAN-3')]]),
      states: new Map(),
      fullyPolled: () => true,
    })).toEqual([{ issue: 'pan-1', rank: 4, position: 1 }, { issue: 'PAN-3', rank: 14, position: 2 }]);
  });
});
