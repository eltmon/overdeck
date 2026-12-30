import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, IssueStep } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { IssueTimes } from './IssueTimes';
import { useIssueTimes } from './useIssueTimes';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const MIN = 60_000;
type Spans = NonNullable<DerivedIssueState['times']>['spans'];

/** Stays one after the other that end now; the last one goes on when `open`. */
function stays(list: ReadonlyArray<readonly [IssueStep, number]>, open = false): Spans {
  let from = NOW - list.reduce((sum, [, minutes]) => sum + minutes, 0) * MIN;
  return list.map(([step, minutes], index) => {
    const span = { step, from, ...(open && index === list.length - 1 ? {} : { to: from + minutes * MIN }) };
    from += minutes * MIN;
    return span;
  });
}

function Shown({ table }: { table: boolean }) { return <IssueTimes model={useIssueTimes('PAN-1', null)} table={table} />; }
function show(derived: Partial<DerivedIssueState>, issue: Record<string, unknown> = {}, table = true) {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review', ...derived } },
    issuesRaw: [{ id: '1', identifier: 'PAN-1', title: 'T', status: 'Open', priority: 0, labels: [], url: '', createdAt: new Date(NOW - 52 * 60 * MIN).toISOString(), updatedAt: '', ...issue }],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  return render(<Shown table={table} />);
}
const cells = (step: IssueStep) => within(document.querySelector<HTMLElement>(`tr[data-step="${step}"]`)!).getAllByRole('cell').map((cell) => cell.textContent);

describe('IssueTimes (PAN-7616)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('says how long it is open, how much of the work was waiting, and what took longest', () => {
    show({ times: { spans: stays([['build', 40], ['review', 31], ['tests', 65], ['merge', 46]]) } });
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent('Open 2d 4h. Worked on for 3h 2m, 61% of it waiting. Longest: waited for tests, 1h 5m.');
  });

  it('adds up two rounds of a step, beside the usual time of one', () => {
    show({ times: { spans: stays([['build', 40], ['review', 6], ['build', 5], ['review', 9], ['tests', 3]], true), usual: { review: 12 * MIN } } });
    expect(cells('review')).toEqual(['Reviewed', '15m', '2 rounds', '12m']);
    expect(cells('build')).toEqual(['Built', '45m', '2 rounds', 'too few finished issues']);
    expect(cells('tests')).toEqual(['Waited for tests (now)', '3m', '', 'too few finished issues']);
  });

  it('says "not known" before the first step it knows, and "not yet" after the present one', () => {
    show({ times: { spans: stays([['review', 10]], true) } });
    expect(['plan', 'start', 'build', 'review', 'tests', 'merge', 'restart', 'closing'].map((step) => cells(step as IssueStep).slice(0, 2).join(': '))).toEqual([
      'Planned: not known', 'Waited for a start: not known', 'Built: not known', 'Reviewed (now): 10m',
      'Waited for tests: not yet', 'Waited for the merge: not yet', 'Waited for a restart: not yet', 'Waited to close: not yet',
    ]);
  });

  it('says "not known" for the wait and the build when nobody wrote down the start, also after a second round', () => {
    const [plan, ...rest] = stays([['plan', 32], ['start', 5], ['review', 12], ['build', 8], ['review', 3], ['tests', 5]], true);
    show({ times: { spans: [plan!, ...rest.slice(1)] } });
    expect(cells('plan').slice(0, 2)).toEqual(['Planned', '32m']);
    expect(cells('start').slice(0, 3)).toEqual(['Waited for a start', 'not known', '']);
    expect(cells('build').slice(0, 3)).toEqual(['Built', 'not known', '']);
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent('Open 2d 4h. The time to build it is not known. Longest of the other steps: planned, 32m.');
  });

  it('sets a present round of more than twice the usual time in the strong weight', () => {
    show({ times: { spans: stays([['build', 90], ['review', 25]], true), usual: { build: MIN, review: 12 * MIN } } });
    const strong = (step: string) => document.querySelector(`tr[data-step="${step}"] td:nth-child(2)`)!.className.includes('--thread-strong-weight');
    expect([strong('review'), strong('build')]).toEqual([true, false]);
  });

  it('draws one segment for each stay: as wide as its time, in the tone of work, wait or now', () => {
    show({ times: { spans: stays([['plan', 10], ['tests', 20], ['merge', 5]], true) } });
    const segments = [...screen.getByRole('img').children] as HTMLElement[];
    expect(segments.map((segment) => [segment.dataset.step, segment.dataset.tone, Number(segment.style.flexGrow) / MIN])).toEqual([
      ['plan', 'work', 10], ['tests', 'wait', 20], ['merge', 'present', 5],
    ]);
    expect(new Set(segments.map((segment) => segment.className)).size).toBe(3);
    expect(screen.getByRole('img')).toHaveAccessibleName('Time in each step: Planned 10m, Waited for tests 20m, Waited for the merge (now) 5m');
  });

  it('shows the present step in the color of a working machine only while an agent works', () => {
    show({ agentLive: true, times: { spans: stays([['build', 10]], true) } });
    expect(screen.getByRole('img').lastElementChild).toHaveAttribute('data-tone', 'live');
  });

  it('outlines the segments of the row that is pointed at', () => {
    show({ times: { spans: stays([['build', 10], ['review', 5], ['build', 10], ['review', 5]], true) } });
    const outlined = () => [...screen.getByRole('img').children].map((segment) => /pointed/.test(segment.className));
    fireEvent.mouseEnter(document.querySelector('tr[data-step="build"]')!);
    expect(outlined()).toEqual([true, false, true, false]);
    fireEvent.mouseLeave(screen.getByTestId('issue-times-table'));
    expect(outlined()).toEqual([false, false, false, false]);
  });

  it('says that the times are gone a day after the issue closed, and that they are not known without a journal', () => {
    const view = show({ state: 'closed' }, { completedAt: new Date(NOW - 28 * 60 * MIN).toISOString() });
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent('Was open 1d 0h. The step times of this issue are no longer kept.');
    expect(screen.queryByRole('img')).toBeNull();
    view.unmount();
    const lately = show({ state: 'closed' }, { completedAt: new Date(NOW - 5 * MIN).toISOString() });
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent('The times of its steps are not known.');
    lately.unmount();
    const unknown = show({});
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent('Open 2d 4h. The times of its steps are not known.');
    unknown.unmount();
    show({ times: { spans: [{ step: 'merge', from: null }] }, state: 'ready' });
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent(/^Open 2d 4h\. Overdeck did not record when the present step began\.$/);
    expect(cells('merge')).toEqual(['Waited for the merge (now)', 'not known', '', 'too few finished issues']);
    expect(screen.getByRole('img')).toHaveAccessibleName('Time in each step: Waited for the merge (now) not known');
  });

  it('says once that the begin of the present step is not known, and why (PAN-7647)', () => {
    const planned: Partial<DerivedIssueState> = { state: 'planned', times: { spans: [{ step: 'start', from: null }] } };
    const card = show(planned, {}, false);
    expect(screen.getByTestId('issue-times').textContent).toBe('Open 2d 4h. Time in the present step: not known. Overdeck did not record when it began.');
    card.unmount();
    show(planned);
    expect(screen.getByTestId('issue-times-summary').textContent).toBe('Open 2d 4h. Overdeck did not record when the present step began.');
    expect(cells('start').slice(0, 2)).toEqual(['Waited for a start (now)', 'not known']);
  });

  it('says it once of a build that began without a record, after a step it knows (PAN-7647)', () => {
    const [plan] = stays([['plan', 30], ['start', 60]]);
    const building: Partial<DerivedIssueState> = { state: 'working', times: { spans: [plan!, { step: 'build', from: null }] } };
    const card = show(building, {}, false);
    expect(screen.getByTestId('issue-times').textContent).toBe(
      'Open 2d 4h. Time in the present step: not known. Overdeck did not record when it began. Longest of the other steps: planned, 30m.',
    );
    card.unmount();
    const page = show(building);
    expect(screen.getByTestId('issue-times-summary').textContent).toBe('Open 2d 4h. Overdeck did not record when the present step began. Longest of the other steps: planned, 30m.');
    expect(cells('build').slice(0, 2)).toEqual(['Built (now)', 'not known']);
    page.unmount();
    // In a later step the sentence is about the build, which is another gap.
    show({ times: { spans: [plan!, ...stays([['review', 10]], true)] } }, {}, false);
    expect(screen.getByTestId('issue-times').textContent).toBe('Open 2d 4h. The time to build it is not known. Longest of the other steps: planned, 30m.');
  });

  it('says that the open time is not known of an issue it has, and nothing before it has the issue (PAN-7647)', () => {
    const undated = show({ state: 'backlog' }, { createdAt: '' });
    expect(screen.getByTestId('issue-times').textContent).toBe('Open: not known.');
    undated.unmount();
    const closed = show({ state: 'closed' });
    expect(screen.getByTestId('issue-times-summary')).toHaveTextContent(/^Was open: not known\. The step times/);
    closed.unmount();
    show({ state: 'backlog' }, { identifier: 'PAN-2' });
    expect(screen.getByTestId('issue-times').textContent).toBe('');
  });

  it('has no step to speak of in the backlog, and no table on the hover card', () => {
    const backlog = show({ state: 'backlog' });
    expect(screen.getByTestId('issue-times').textContent).toBe('Open 2d 4h.');
    backlog.unmount();
    show({ times: { spans: stays([['build', 10]], true) } }, {}, false);
    expect(screen.getByRole('img')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
