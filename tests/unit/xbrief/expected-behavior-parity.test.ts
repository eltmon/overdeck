/** PAN-7863: the Plan tab and the CLI give the same state and owner to every expected behavior. */
import { expect, it } from 'vitest';
import { expectedBehaviors } from '../../../src/dashboard/frontend/src/components/xbrief/document/expectedBehavior.js';
import { behaviorRows, readExpectedBehaviors } from '../../../src/lib/xbrief/expected-behaviors.js';
import type { XBriefDocument, XBriefItem } from '../../../src/lib/xbrief/types.js';

const criterion = (id: string, metadata: Record<string, unknown> = {}, status = 'pending') =>
  ({ id, title: `Criterion ${id}`, status, metadata: { kind: 'acceptance_criterion', ...metadata } });
const items = [
  { id: 'a', title: 'Item a', status: 'pending', items: [criterion('a.ac1'), criterion('a.ac2', {}, 'cancelled'), { id: 'a.note', title: 'Note', status: 'pending' }] },
  { id: 'b', title: 'Item b', status: 'completed', subItems: [criterion('b.ac1', { scenario: 'pay.once' })] },
  { id: 'c', title: 'Item c', status: 'cancelled', items: [criterion('c.ac1', { scenario: 'gone' })] },
  { id: 'd', title: 'Item d', status: 'pending', metadata: { deferred: true }, items: [criterion('d.ac1')] },
  { id: 'e', title: 'Item e', status: 'pending' },
] as unknown as XBriefItem[];

const base = { expected: 'A result', basis: 'explicit', source: { type: 'request', quote: 'q' }, foundBy: 'planner' };
const covered = (item: string, criterionId?: string, more = {}) => ({ type: 'covered', item, ...(criterionId ? { criterion: criterionId } : {}), ...more });
const scenario = (id: string) => ({ type: 'scenario', id });

const entries: unknown[] = [
  base,
  ...[
    covered('a'), covered('a', 'a.ac1', { added: true }), covered('a', 'a.ac2'), covered('a', 'a.note'), covered('b', 'a.ac1'), covered('b', 'b.ac1'),
    covered('c'), covered('d'), covered('e'), covered('e', 'e.ac1'), covered('missing'), covered(''), covered('a', '', { criterion: '' }), covered('a', 'a.ac1', { added: false }),
    { type: 'excluded', reason: 'Out of scope' }, { type: 'excluded', reason: ' ' }, { type: 'excluded' }, { type: 'later' }, null, 'covered',
  ].map((decision) => ({ ...base, decision })),
  { ...base, source: scenario('pay.once') },
  { ...base, source: scenario('gone') },
  { ...base, source: scenario('pay.once'), decision: covered('missing') },
  { ...base, basis: 'inferred', foundBy: 'critic' },
  { ...base, basis: 'guess' }, { ...base, foundBy: 'user' }, { ...base, expected: ' ' }, { ...base, source: { type: 'request' } }, { ...base, source: null },
  7, null, [], {},
].map((entry, index) => (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && 'expected' in entry ? { id: `e-${index}`, ...entry } : entry));

function document(expectedBehaviorList: unknown): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
    plan: { id: 'x', title: 'X', status: 'draft', items, edges: [], metadata: { expectedBehaviors: expectedBehaviorList as never } },
  };
}

it.each([
  ['every kind of entry', [...entries, { ...base, id: 'Not Valid' }, { ...base }]],
  ['no list', undefined],
  ['a value that is no list', { id: 'x' }],
])('agrees with behaviorRows on %s', (_name, list) => {
  const doc = document(list);
  const shown = expectedBehaviors(doc as never);
  expect(shown.behaviors.map(({ index: _index, owner, ...view }) => ({ ...view, owner: owner ?? null }))).toEqual(
    behaviorRows(doc).map(({ owner, ...row }) => ({
      ...row,
      owner: owner ? { id: owner.criterion ?? owner.item, title: owner.criterion ? owner.criterionTitle : owner.itemTitle } : null,
    })),
  );
  if (Array.isArray(list)) expect(shown.unreadable).toBe(list.length - readExpectedBehaviors(doc).behaviors.length);
});
