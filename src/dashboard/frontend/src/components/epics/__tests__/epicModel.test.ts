/** What the epic page shows, worked out from one answer (PAN-7139): Open next, the groups, the progress and the loops. */
import { describe, expect, it } from 'vitest';
import type { EpicReadResponse } from '@overdeck/contracts';

import type { EpicConversation } from '../../issue-detail/useIssueConversations';
import { closesLoop, epicEntries, epicFinds, epicGroups, epicNext, epicProgress, shortPr, waitersOf } from '../epicModel';
import { epicSignalView, epicStateTone, prStateText } from '../epicText';
import { conversation, epicOf, found, loose, mergedPr, preview, pullRequest, readyPr, ticket, wait } from './epicFixtures';

const asking = (name: string, over: Partial<EpicConversation> = {}): EpicConversation =>
  ({ ...conversation(name), readOnly: false, ticket: null, asks: 'Has a question', ...over });
const next = (epic: EpicReadResponse, conversations: EpicConversation[] = []) => epicNext(epic, conversations);

describe('epicNext', () => {
  it('1 merges the ready pull request that most rows wait for; the order of the list breaks a tie', () => {
    const [web, api] = [readyPr('web', 1), readyPr('api', 2)];
    const waiting = (repo: string, number: number, on: typeof api) => {
      const pr = readyPr(repo, number);
      return { ...pr, waits: [wait(pr, preview('api', on.number))] };
    };
    const epic = epicOf([
      ticket('F-1', 'needs-you', { pullRequests: [web] }),
      ticket('F-2', 'needs-you', { pullRequests: [api] }),
      ticket('F-3', 'blocked', { pullRequests: [waiting('web', 3, api)] }),
    ], { attached: [loose(9, waiting('docs', 4, api), 'blocked')] });

    expect(next(epic, [asking('c')])).toEqual({
      kind: 'merge', title: 'Merge api #2', text: 'F-2 · Approved, and every check passes. F-3 and docs #4 wait for it.',
      action: { label: 'Merge on GitHub', href: api.url },
    });
    expect(next(epicOf([ticket('F-1', 'needs-you', { pullRequests: [web] }), ticket('F-2', 'needs-you', { pullRequests: [api] })])).title).toBe('Merge web #1');
  });

  it('1 never chooses a ready pull request that waits, is on a blocked or finished ticket, or is only found', () => {
    const waiting = readyPr('web', 1);
    waiting.waits = [wait(waiting, preview('api', 9))];
    const epic = epicOf([
      ticket('F-1', 'blocked', { pullRequests: [waiting, readyPr('api', 2)] }),
      ticket('F-2', 'finished', { pullRequests: [readyPr('api', 3)] }),
      ticket('F-3', 'not-started', { found: [found('web', 4, { title: 'Approved and ready' })] }),
    ]);
    expect(next(epic).kind).toBe('blocked');
  });

  it('1 says who approved it, and offers a loose one after its wait is done', () => {
    const pr = readyPr('docs', 5, { review: 'none' });
    pr.waits = [wait(pr, preview('api', 9, { state: 'merged' }), { done: true, status: 'merged' })];
    expect(next(epicOf([], { attached: [loose(1, pr, 'needs-you')] }))).toMatchObject({ title: 'Merge docs #5', text: 'Overdeck\'s merge gate approved it, and every check passes.' });
  });

  it('2 answers a conversation, before failing checks', () => {
    const epic = epicOf([ticket('F-1', 'needs-you', { pullRequests: [pullRequest('web', 1, { checks: 'failing' })] })]);
    const question = asking('c1', { title: 'Check the load', pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [{ question: 'Is 400 right?', options: [] }] } });
    expect(next(epic, [asking('quiet', { asks: null }), question])).toEqual({
      kind: 'answer', title: 'Answer "Check the load"', text: 'It asks: "Is 400 right?"', action: { label: 'Open conversation', conversation: question },
    });
    expect(next(epic, [asking('c2', { asks: 'Needs your input' })]).text).toBe('Needs your input.');
  });

  it('3 fixes failing checks anywhere first, then requested changes', () => {
    const changes = ticket('F-1', 'needs-you', { pullRequests: [pullRequest('web', 1, { review: 'changes-requested' })] });
    const failing = ticket('F-2', 'needs-you', { pullRequests: [pullRequest('api', 2, { checks: 'failing' })] });
    expect(next(epicOf([changes, failing]))).toMatchObject({ kind: 'fix', title: 'Fix the checks of api #2', action: { label: 'Open pull request', href: failing.pullRequests[0]!.url } });
    expect(next(epicOf([changes])).title).toBe('Change web #1 as its review asks');
  });

  it('4 opens any other ticket that needs the operator', () => {
    const waiting = ticket('F-1', 'needs-you', { stateText: 'Waiting for your push' });
    expect(next(epicOf([waiting]))).toEqual({ kind: 'ticket', title: 'F-1: Waiting for your push', text: 'Title of F-1', action: { label: 'Open ticket', ticket: waiting } });
  });

  it('5 and 6 tell an epic that the tracker finished from one whose needed work is finished', () => {
    const work = [ticket('F-1', 'finished'), ticket('F-2', 'not-started', { optional: { id: 1 } })];
    expect(next(epicOf(work, { finished: true, trackerStatus: 'Done' }))).toMatchObject({ kind: 'finished', title: 'This epic is finished', action: null });
    expect(next(epicOf(work))).toEqual({
      kind: 'work-finished', title: 'All needed work is finished',
      text: 'FERRY-200 is still In progress in Jira. When you close it there, it moves to Finished here. Overdeck doesn\'t change it.',
      action: { label: 'Open in Jira', href: 'https://tracker.test/browse/FERRY-200' },
    });
  });

  it('7 says what a blocked row waits for', () => {
    const pr = pullRequest('web', 1);
    pr.waits = [wait(pr, preview('gate', 8), { done: true }), wait(pr, preview('gate', 9), { until: 'deployed' })];
    expect(next(epicOf([ticket('F-1', 'blocked', { pullRequests: [pr] })]))).toMatchObject({ title: 'Nothing needs you now', text: 'F-1 moves next, when gate #9 is deployed.', action: null });
  });

  it('8 says that found pull requests do not count yet', () => {
    const one = ticket('F-1', 'in-progress', { found: [found('web', 1)] });
    expect(next(epicOf([one]))).toMatchObject({ kind: 'found', title: 'No confirmed pull request needs you', text: '1 found pull request does not count until you confirm it.' });
    expect(next(epicOf([one, ticket('F-2', 'not-started', { found: [found('web', 2)] })])).text).toBe('2 found pull requests do not count until you confirm them.');
  });

  it('9 names the first work that moves by itself', () => {
    const rows = [
      ticket('F-1', 'in-progress', { stateText: 'Agent working' }), ticket('F-2', 'merged-not-finished'), ticket('F-3', 'not-started'),
      ticket('F-4', 'unknown'), ticket('F-5', 'finished', { optional: { id: 1 } }),
    ];
    const texts = rows.map((_, index) => next(epicOf(rows.slice(index))).text);
    expect(texts).toEqual([
      'F-1: Agent working.', 'F-2 moves next, when someone finishes it in Jira.', 'F-3 has not started yet.', 'F-4: Status unknown: Jira did not answer.', 'No open work is left.',
    ]);
    expect(next(epicOf([])).text).toBe('There is no work here yet.');
  });
});

describe('epicEntries', () => {
  it('takes the word of a ticket that Overdeck has a state for, but not of a replaced one (PAN-8028)', () => {
    const epic = epicOf([ticket('F-1', 'in-progress'), ticket('F-2', 'not-started'), ticket('F-3', 'finished', { stateText: 'Replaced by F-1', replaced: { id: 6, by: 'F-1' } })]);
    const texts = epicEntries(epic, (key) => (key === 'F-2' ? undefined : 'Building')).map((entry) => entry.stateText);
    expect(texts).toEqual(['Building', 'Not started', 'Replaced by F-1']);
  });
});

describe('epicGroups', () => {
  it('puts every state in its group, in order, and leaves out empty groups', () => {
    const epic = epicOf([
      ticket('F-1', 'finished'), ticket('F-2', 'not-started'), ticket('F-3', 'merged-not-finished'), ticket('F-4', 'unknown'),
      ticket('F-5', 'in-progress'), ticket('F-6', 'blocked'), ticket('F-7', 'needs-you'),
    ], { attached: [loose(1, readyPr('docs', 5), 'needs-you')] });
    const groups = epicGroups(epic, [asking('c1'), asking('c2', { asks: null })]);
    expect(groups.map(({ label, entries }) => [label, entries.map((entry) => entry.id)])).toEqual([
      ['Waiting for you', ['F-7', 'docs #5', 'c1']], ['Blocked', ['F-6']], ['In progress', ['F-5']], ['Status unknown', ['F-4']],
      ['Merged, not finished', ['F-3']], ['Not started', ['F-2']], ['Finished', ['F-1']],
    ]);
    expect(epicGroups(epicOf([ticket('F-1', 'blocked')]), []).map((group) => group.id)).toEqual(['blocked']);
    expect(epicGroups(epicOf('unsupported'), [])).toEqual([]);
  });
});

describe('epicProgress', () => {
  it('has one segment per needed ticket and leaves out optional and replaced ones', () => {
    const epic = epicOf([
      ticket('F-1', 'in-progress'), ticket('F-2', 'finished'), ticket('F-3', 'merged-not-finished'),
      ticket('F-4', 'not-started', { optional: { id: 1 } }), ticket('F-5', 'finished', { replaced: { id: 2, by: 'F-1' } }),
    ]);
    expect(epicProgress(epic)).toEqual({ segments: ['finished', 'merged', 'open'], text: '1 of 3 needed tickets finished. 1 more is merged but not finished in Jira.' });
    expect(epicProgress(epicOf([ticket('F-1', 'finished')])).text).toBe('1 of 1 needed ticket finished.');
  });
});

describe('waits', () => {
  it('finds who waits for a pull request in any letter case, once per row, and only while the wait is open', () => {
    const [a, b, done] = [pullRequest('web', 1), pullRequest('web', 2), pullRequest('web', 3)];
    a.waits = [wait(a, preview('Api', 9))];
    b.waits = [wait(b, preview('Api', 9))];
    done.waits = [wait(done, preview('Api', 9), { done: true })];
    const entries = epicEntries(epicOf([ticket('F-1', 'blocked', { pullRequests: [a, b] }), ticket('F-2', 'in-progress', { pullRequests: [done] })]));
    expect(waitersOf('https://github.com/acme/Api/pull/9/', entries).map((entry) => entry.id)).toEqual(['F-1']);
  });

  it('sees a loop directly and through others', () => {
    const [a, b, c] = [pullRequest('web', 1), pullRequest('web', 2), pullRequest('web', 3)];
    b.waits = [wait(b, preview('web', 1))];
    c.waits = [wait(c, preview('web', 2), { done: true })];
    const entries = epicEntries(epicOf([ticket('F-1', 'blocked', { pullRequests: [a, b, c] })]));
    expect(closesLoop(a.url, b.url, entries)).toBe(true);
    expect(closesLoop(a.url, c.url, entries)).toBe(true);
    expect(closesLoop(c.url, a.url, entries)).toBe(false);
  });
});

describe('words', () => {
  it('names a pull request by the last part of its repository', () => {
    expect(shortPr(pullRequest('web', 12))).toBe('web #12');
    expect(shortPr({ url: 'https://git.acme.test/group/sub/api/-/merge_requests/7', repository: 'group/sub/api', number: 7 })).toBe('api !7');
  });

  it('lists every pair that has no answer', () => {
    const epic = epicOf([ticket('F-1', 'not-started', { found: [found('Web', 1)] }), ticket('F-2', 'not-started', { found: [found('Web', 1), found('api', 2)] })]);
    expect(epicFinds(epic).map((find) => find.id)).toEqual([
      'F-1 https://github.com/acme/web/pull/1', 'F-2 https://github.com/acme/web/pull/1', 'F-2 https://github.com/acme/api/pull/2',
    ]);
  });

  it('says the state of a pull request', () => {
    expect(prStateText(pullRequest('web', 1, { isDraft: true, review: 'approved' }))).toBe('Draft · Approved · checks passing');
    expect(prStateText(pullRequest('web', 1, { checks: 'running' }))).toBe('No review yet · checks running');
    expect(prStateText(mergedPr('web', 1))).toBe('Merged');
    expect(prStateText(pullRequest('web', 1, { state: 'closed' }))).toBe('Closed, not merged');
    expect(prStateText(pullRequest('web', 1, { state: 'unknown' }))).toBe('Could not be read');
    expect(prStateText(pullRequest('web', 1, { stale: true }))).toBe('Open · could not be read just now');
  });

  it('gives one tone to a row', () => {
    const tone = (over: Parameters<typeof ticket>[2], state: Parameters<typeof ticket>[1]) => epicStateTone(ticket('F-1', state, over));
    expect(tone({ pullRequests: [pullRequest('web', 1, { checks: 'failing' })] }, 'needs-you')).toEqual({ tone: 'destructive', hollow: false });
    expect(tone({ pullRequests: [readyPr('web', 1)] }, 'needs-you').tone).toBe('warning');
    expect(tone({ agentLive: true }, 'in-progress').tone).toBe('info');
    expect(tone({}, 'in-progress').tone).toBe('muted');
    expect(tone({}, 'finished').tone).toBe('success');
    expect(tone({}, 'not-started')).toEqual({ tone: 'muted', hollow: true });
  });

  it('counts conversations with a question into what waits for the operator, unless the epic is finished', () => {
    expect(epicSignalView({ name: 'needs-you', count: 2 }, 1)).toEqual({ tone: 'warning', text: '3 wait for you' });
    expect(epicSignalView({ name: 'work-finished', count: 0 }, 1).text).toBe('1 waits for you');
    expect(epicSignalView({ name: 'work-finished', count: 0 }, 0)).toEqual({ tone: 'success', text: 'Work finished' });
    expect(epicSignalView({ name: 'finished', count: 0 }, 1).text).toBe('Finished');
    expect(epicSignalView({ name: 'blocked', count: 2 }, 0)).toEqual({ tone: 'muted', text: '2 blocked' });
    expect(epicSignalView({ name: 'in-progress', count: 0 }, 0).text).toBe('In progress');
    expect(epicSignalView(null, 0).text).toBe('Not read yet');
  });
});
