/** PAN-8034 — the rows of Home, of all projects and of a chosen one. */
import { describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { NeedsYouItem } from '../selectors/needsYou';
import { bucketSimpleHome, type SimpleIssueDerivation } from './derive';
import { homeRows, type HomeRows } from './homeRows';
import { justFiled } from './justFiled';
import { coveredIssueIds, simpleNeedsYouCards, simpleSecondarySections } from './needsYouCards';
import type { HomeDerivations } from './useHomeDerivations';

const NOW = Date.now();
function d(id: string, state: string, over: Record<string, unknown> = {}): SimpleIssueDerivation {
  const { reason, minutesOld, ...rest } = over as { reason?: string; minutesOld?: number };
  return {
    issue: { identifier: id, title: `Title ${id}`, createdAt: new Date(NOW - (minutesOld ?? 0) * 60_000).toISOString() },
    display: { state, title: 'Word', sentence: '', primaryAction: null, needsYouReason: reason ?? null },
    activityAt: new Date(NOW).toISOString(),
    ...rest,
  } as unknown as SimpleIssueDerivation;
}

function homeOf(derivations: SimpleIssueDerivation[], needsItems: NeedsYouItem[] = []): HomeDerivations {
  const buckets = bucketSimpleHome(derivations);
  const byIdentifier = new Map(derivations.map((one) => [one.issue.identifier.toLowerCase(), one]));
  const covered = coveredIssueIds(needsItems);
  return {
    derivations, buckets, byIdentifier, needsItems, covered,
    cards: simpleNeedsYouCards(needsItems, byIdentifier),
    secondary: simpleSecondarySections(buckets.needsYou, needsItems),
    working: buckets.working.filter((one) => !covered.has(one.issue.identifier)),
    filed: justFiled(derivations),
  };
}

const item = (key: string, projectKey?: string, over: Partial<NeedsYouItem> = {}): NeedsYouItem =>
  ({ key, kind: 'decision', title: key, ask: '', open: vi.fn(), projectKey, ...over });
const pause = (issueId: string): AgentSnapshot => ({ id: `agent-${issueId}`, issueId, status: 'stopped', role: 'work', paused: true });
/** The prefix of the issue names its project. */
const only = (projectKey: string) => ({ projectKey, projectOf: (issueId: string) => issueId.split('-')[0]!.toLowerCase() });
const ids = (rows: SimpleIssueDerivation[]) => rows.map((one) => one.issue.identifier);
const all = (rows: HomeRows) => [
  ids(rows.ready), ids(rows.readyToStart), ids(rows.working), ids(rows.trouble.map(({ derivation }) => derivation)),
  rows.paused.map(({ agent }) => agent.issueId), ids(rows.finished),
];

const ISSUES = ['A', 'B'].flatMap((project) => [
  d(`${project}-1`, 'ready'),
  d(`${project}-2`, 'needs-you', { reason: 'start-work' }),
  d(`${project}-3`, 'working'),
  d(`${project}-4`, 'needs-you', { reason: 'stuck' }),
  d(`${project}-5`, 'working'),
  d(`${project}-6`, 'done'),
]);

describe('homeRows', () => {
  it('has every row without a project, and nothing waits outside', () => {
    const rows = homeRows(homeOf(ISSUES, [item('a', 'a'), item('none')]), [pause('A-5')]);
    expect(all(rows)).toEqual([['A-1', 'B-1'], ['A-2', 'B-2'], ['A-3', 'B-3', 'B-5'], ['A-4', 'B-4'], ['A-5'], ['A-6', 'B-6']]);
    expect(rows.cards).toHaveLength(2);
    expect(rows.outside).toBe(0);
    expect(rows.empty).toBe(false);
  });

  it('has the rows of the chosen project in every list', () => {
    const rows = homeRows(homeOf(ISSUES), [pause('A-5'), pause('B-5')], only('a'));
    expect(all(rows)).toEqual([['A-1'], ['A-2'], ['A-3'], ['A-4'], ['A-5'], ['A-6']]);
    expect(rows.paused[0]!.derivation?.issue.title).toBe('Title A-5');
  });

  it('counts each answer that waits outside, also of an item without a project', () => {
    const twoAsk = { kind: 'pending-input', subjects: [{ agentId: 'x' }, { agentId: 'y' }] } as unknown as Partial<NeedsYouItem>;
    const rows = homeRows(homeOf([], [item('a', 'a'), item('b', 'b', twoAsk), item('none')]), [], only('a'));
    expect(rows.cards.map((card) => card.item.key)).toEqual(['a']);
    expect(rows.needsItems).toHaveLength(1);
    expect(rows.outside).toBe(3);
  });

  it('shows up to five filed issues of the project, also behind newer ones of another', () => {
    const filed = [
      ...[1, 2, 3].map((n) => d(`B-${n}`, 'not-started', { minutesOld: n })),
      ...[11, 12, 13].map((n) => d(`A-${n}`, 'not-started', { minutesOld: n })),
    ];
    expect(ids(homeRows(homeOf(filed), []).filed)).toEqual(['B-1', 'B-2', 'B-3', 'A-11', 'A-12']);
    expect(ids(homeRows(homeOf(filed), [], only('a')).filed)).toEqual(['A-11', 'A-12', 'A-13']);
  });

  it('shows an issue with a pause only as paused', () => {
    const rows = homeRows(homeOf(ISSUES), [pause('A-3'), pause('A-4')], only('a'));
    expect(ids(rows.working)).toEqual(['A-5']);
    expect(rows.trouble).toEqual([]);
    expect(rows.paused).toHaveLength(2);
  });

  it('does not bring back an issue that an item of another project covers', () => {
    const rows = homeRows(homeOf(ISSUES, [item('b', 'b', { kind: 'issue', issueId: 'A-3' })]), [], only('a'));
    expect(ids(rows.working)).toEqual(['A-5']);
  });

  it('is empty for an unknown project, while the others have work', () => {
    expect(homeRows(homeOf(ISSUES), [], only('gone')).empty).toBe(true);
    expect(homeRows(homeOf([]), []).empty).toBe(true);
  });
});
