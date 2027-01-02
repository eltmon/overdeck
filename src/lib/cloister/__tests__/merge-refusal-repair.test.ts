import { beforeEach, describe, expect, it, vi } from 'vitest';
import { edgeNotificationFromEvent } from '../../push/classify.js';
import { buildUnreviewedWorkspacePrompt, buildWorkflowMergePrompt, type MergeRefusalRepairDeps, noteMergeRefusal, resetMergeRefusalsForTests, tickMergeRefusals } from '../merge-refusal-repair.js';
import { openMergeRefusal, refusalData } from '../merge-refusal.js';
import type { PipelineJournalEntry } from '../pipeline-journal.js';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const pushPolicy = vi.hoisted(() => vi.fn(() => 'agent'));
vi.mock('../../projects/push-policy.js', () => ({ issuePushPolicy: pushPolicy }));

const MINUTE = 60_000;
const PATH = '/w/feature-pan-1';
const PR = 'https://github.com/o/r/pull/7';

describe('refused merges that nobody was told about yet (PAN-7580)', () => {
  let now: number;
  let journals: Map<string, PipelineJournalEntry[]>;
  let known: { open: boolean; head: string | null } | null;
  const deliver = vi.fn(async (..._args: string[]) => ({ delivered: true, queuedToMail: false }) as { delivered: boolean; queuedToMail: boolean; reason?: string });
  const resolveTarget = vi.fn();
  const read = vi.fn((path: string) => journals.get(path) ?? []);
  let deps: MergeRefusalRepairDeps;

  const journal = (type: PipelineJournalEntry['type'], data: Record<string, unknown> = {}, path = PATH) => {
    journals.set(path, [...(journals.get(path) ?? []), { at: new Date(now).toISOString(), type, issueId: 'PAN-1', data }]);
  };
  const refused = (head: string) => journal('merge.failed', { reason: 'GitHub does not let Overdeck merge PR #7', refusal: 'workflow-files', refusedTo: 'app', files: ['ci.yml'], head, prUrl: PR });
  const later = (minutes: number) => { now += minutes * MINUTE; };
  const tick = () => tickMergeRefusals(deps);
  const written = (path = PATH) => (journals.get(path) ?? []).filter(({ type }) => type.startsWith('merge.re')).map(({ type, data }) => [type, data]);

  beforeEach(() => {
    now = Date.UTC(2026, 11, 27, 10);
    journals = new Map();
    known = null;
    deliver.mockReset().mockResolvedValue({ delivered: true, queuedToMail: false });
    resolveTarget.mockReset().mockResolvedValue({ agentId: 'agent-pan-1' });
    read.mockClear();
    pushPolicy.mockReturnValue('agent');
    resetMergeRefusalsForTests();
    deps = {
      listWorkspaces: () => [{ issueId: 'PAN-1', path: PATH }, { issueId: 'PAN-2', path: '/w/feature-pan-2' }],
      readJournal: read, appendEntry: ((path: string, entry: PipelineJournalEntry) => { journal(entry.type, entry.data, path); }) as never,
      isPaused: () => false, mayMessage: () => true, knownPullRequest: () => known, resolveTarget: resolveTarget as never, deliver: deliver as never,
      now: () => now, log: () => {},
    };
  });

  it('asks the agent once per head, also after a restart and after another try at the same head', async () => {
    refused('aaaaaaaa');
    await tick();
    await tick();
    resetMergeRefusalsForTests();
    await tick();
    later(5);
    journal('merge.attempted');
    refused('aaaaaaaa');
    await tick();
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith('agent-pan-1', expect.stringContaining('pan sync-main PAN-1'), 'merge-refusal:pan-1:aaaaaaaa', 'merge-refusal');
    expect(written()).toEqual([['merge.repair-requested', { agentId: 'agent-pan-1', head: 'aaaaaaaa' }]]);

    journal('review.requested');
    await tick();
    refused('bbbbbbbb');
    noteMergeRefusal('PAN-1', PATH);
    await tick();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]![2]).toBe('merge-refusal:pan-1:bbbbbbbb');
  });

  // What happened to #7569: it merged main and was green, but meanwhile another merge had changed the file again.
  it('asks again when the new head is refused too, because main changed the file once more', async () => {
    refused('aaaaaaaa');
    await tick();
    later(20);
    journal('review.requested');
    journal('verification.started');
    journal('review.verdict', { verdict: 'APPROVED' });
    later(20);
    journal('merge.attempted');
    refused('bbbbbbbb');
    noteMergeRefusal('PAN-1', PATH);
    await tick();
    expect(deliver.mock.calls.map(([, , key]) => key)).toEqual(['merge-refusal:pan-1:aaaaaaaa', 'merge-refusal:pan-1:bbbbbbbb']);
    later(44); // counted from the second question
    await tick();
    expect(written().map(([type]) => type)).toEqual(['merge.repair-requested', 'merge.repair-requested']);
    later(1);
    await tick();
    expect(written().at(-1)).toEqual(['merge.refusal-escalated', { reason: 'the agent was asked, and there is no new head', head: 'bbbbbbbb' }]);
  });

  it.each([
    ['no agent can be reached', () => { resolveTarget.mockResolvedValue({ needsYou: true, reason: 'gone' }); }],
    ['no agent can be reached', () => { deliver.mockResolvedValue({ delivered: false, queuedToMail: false, reason: 'dead pane' }); }],
    ['no agent can be reached', () => { deliver.mockRejectedValue(new Error('socket closed')); }],
    ['agents may not be messaged now', () => { deps.mayMessage = () => false; }], // a frozen Deacon
  ])('tells a person at once, and once: %s (%#)', async (reason, arrange) => {
    arrange();
    refused('aaaaaaaa');
    await tick();
    await tick();
    expect(written()).toEqual([['merge.refusal-escalated', { reason, head: 'aaaaaaaa' }]]);
  });

  it('tells a person when the agent was asked and nothing moved for 45 minutes', async () => {
    refused('aaaaaaaa');
    await tick();
    later(44);
    await tick();
    expect(written()).toHaveLength(1);
    later(1);
    await tick();
    await tick();
    expect(written().slice(1)).toEqual([['merge.refusal-escalated', { reason: 'the agent was asked, and there is no new head', head: 'aaaaaaaa' }]]);
    // The person tries again without a change: it is stuck as before, and says so without another 45 minutes.
    journal('merge.attempted');
    refused('aaaaaaaa');
    await tick();
    expect(written().map(([type]) => type)).toEqual(['merge.repair-requested', 'merge.refusal-escalated', 'merge.refusal-escalated']);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('calls nobody while the checks of the new head run, or once the pull request was merged by hand', async () => {
    refused('aaaaaaaa');
    await tick();
    known = { open: true, head: 'bbbbbbbb' };
    later(60);
    await tick();
    known = { open: false, head: 'aaaaaaaa' };
    await tick();
    expect(written()).toHaveLength(1);
  });

  it('tells a person once about a merge that was tried for 45 minutes, counted from its first moment', async () => {
    journal('merge.attempted');
    journal('merge.retrying', { passing: 'no-answer', since: new Date(now).toISOString(), reason: 'fetch failed', head: 'aaaaaaaa', where: 'merge' });
    later(44);
    journal('merge.attempted');
    await tick();
    expect(written()).toHaveLength(1);
    later(1);
    await tick();
    journal('merge.attempted');
    later(60);
    await tick();
    expect(written().slice(1)).toEqual([['merge.refusal-escalated', { reason: 'still no-answer after 45 minutes', head: 'aaaaaaaa' }]]);
    expect(deliver).not.toHaveBeenCalled();
  });

  describe('a workspace that is not at the reviewed head (PAN-8279)', () => {
    const REASON = 'Cannot merge: the workspace HEAD cccccccccccc is not the PR head aaaaaaaaaaaa, so the merge would push or verify commits nobody reviewed.';
    const ahead = (head = 'aaaaaaaa') => journal('merge.failed', refusalData(REASON, { head, prUrl: PR }));

    it('asks the agent once per head about commits nobody reviewed', async () => {
      ahead();
      await tick();
      await tick();
      later(5);
      journal('merge.attempted');
      ahead();
      noteMergeRefusal('PAN-1', PATH);
      await tick();
      expect(deliver).toHaveBeenCalledExactlyOnceWith('agent-pan-1', expect.stringContaining(`The reason: ${REASON}`), 'merge-refusal:pan-1:aaaaaaaa', 'merge-refusal');
      expect(written()).toEqual([['merge.repair-requested', { agentId: 'agent-pan-1', head: 'aaaaaaaa' }]]);

      journal('review.requested');
      await tick();
      ahead('bbbbbbbb');
      noteMergeRefusal('PAN-1', PATH);
      await tick();
      expect(deliver).toHaveBeenCalledTimes(2);
    });

    it('tells a person after 45 minutes', async () => {
      ahead();
      await tick();
      later(44);
      await tick();
      expect(written()).toHaveLength(1);
      later(1);
      await tick();
      await tick();
      expect(written().slice(1)).toEqual([['merge.refusal-escalated', { reason: 'the agent was asked, and there is no new head', head: 'aaaaaaaa' }]]);
    });

    it('tells a person at once when no agent can be reached', async () => {
      resolveTarget.mockResolvedValue({ needsYou: true, reason: 'gone' });
      ahead();
      await tick();
      expect(written()).toEqual([['merge.refusal-escalated', { reason: 'no agent can be reached', head: 'aaaaaaaa' }]]);
      expect(deliver).not.toHaveBeenCalled();
    });

    it('says what to do ahead, behind and with push policy operator', () => {
      ahead();
      const prompt = () => buildUnreviewedWorkspacePrompt('PAN-1', openMergeRefusal(journals.get(PATH)!)!);
      expect(prompt()).toContain('PR #7 of PAN-1 (head aaaaaaaa) is approved, but it was not merged.');
      expect(prompt()).toContain('never git stash');
      expect(prompt()).toMatch(/Ahead: .*git revert.*Push the branch, then run `pan review request PAN-1`/);
      expect(prompt()).toContain('git merge --ff-only origin/$(git branch --show-current)');
      expect(prompt()).toContain('pan ask PAN-1 "PR #7 is approved, and its workspace is at its head again. Please press Merge on the issue page." --option "I have merged it" --option "Leave it open"');
      expect(prompt()).not.toMatch(/pan merge|gh pr merge/);
      pushPolicy.mockReturnValue('operator');
      expect(prompt()).toContain('run `pan done PAN-1`; the operator pushes the new head');
      expect(prompt()).not.toContain('pan review request');
    });
  });

  it('leaves a paused issue and any other refusal alone', async () => {
    refused('aaaaaaaa');
    deps.isPaused = () => true;
    await tick();
    deps.isPaused = () => false;
    journal('merge.attempted');
    journal('merge.failed', { reason: 'Workspace does not exist' });
    await tick();
    expect(written()).toEqual([]);
  });

  it('reads every journal once, and then only those with an open refusal', async () => {
    refused('aaaaaaaa');
    await tick();
    read.mockClear();
    await tick();
    expect(read.mock.calls).toEqual([[PATH]]);
    journal('merge.completed');
    await tick();
    read.mockClear();
    await tick();
    expect(read).not.toHaveBeenCalled();
  });

  it('records nothing while the agent waits for memory, and asks again (PAN-8472)', async () => {
    resolveTarget.mockResolvedValue({ waitsForMemory: true, reason: 'too little memory' });
    refused('aaaaaaaa');
    await tick();
    await tick();
    expect(resolveTarget).toHaveBeenCalledTimes(2);
    expect(deliver).not.toHaveBeenCalled();
    expect(written()).toEqual([]);
  });

  it('says what to do, and what to do when the push is refused as well', () => {
    refused('aaaaaaaa');
    const prompt = buildWorkflowMergePrompt('PAN-1', openMergeRefusal(journals.get(PATH)!)!);
    expect(prompt).toContain('pan review request PAN-1');
    expect(prompt).toContain('do not try another credential');
    expect(prompt).toContain('pan ask PAN-1 "PR #7 is approved and stuck: GitHub does not let Overdeck change ci.yml. Please open it on GitHub and press Merge there."');
    pushPolicy.mockReturnValue('operator');
    expect(buildWorkflowMergePrompt('PAN-1', openMergeRefusal(journals.get(PATH)!)!)).toContain('the operator pushes the new head');
  });

  it('sends a phone message only when a person can act', () => {
    const push = (type: string, data: Record<string, unknown> = {}) => edgeNotificationFromEvent({ type: 'pipeline.journal', sequence: 1, timestamp: '2026-12-27T10:00:00Z', payload: { issueId: 'PAN-1', entry: { type, at: '2026-12-27T10:00:00Z', issueId: 'PAN-1', data } } } as never, {} as never);
    expect(push('merge.failed', { reason: 'Workspace does not exist' })).toMatchObject({ kind: 'failed', body: 'Merge failed.' });
    expect(push('merge.refusal-escalated', { reason: 'x' })).toMatchObject({ kind: 'failed', body: 'A merge is stuck and needs you.' });
    for (const refusal of ['workflow-files', 'unreviewed-workspace']) expect(push('merge.failed', { refusal })).toBeNull();
    for (const quiet of ['merge.retrying', 'merge.repair-requested']) expect(push(quiet)).toBeNull();
  });
});

it("asks nobody about a refused merge of another dashboard's issue (PAN-7850)", async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  resetMergeRefusalsForTests();
  const at = Date.UTC(2026, 11, 27, 10);
  const deliver = vi.fn(async () => ({ delivered: true, queuedToMail: false }));
  const deps = {
    listWorkspaces: () => [{ issueId: 'PAN-1', path: PATH }],
    readJournal: () => [{ at: new Date(at).toISOString(), type: 'merge.failed', issueId: 'PAN-1', data: { reason: 'refused', refusal: 'workflow-files', refusedTo: 'app', files: ['ci.yml'], head: 'aaaaaaaa', prUrl: PR } }],
    appendEntry: () => {}, isPaused: () => false, mayMessage: () => true, knownPullRequest: () => null,
    resolveTarget: async () => ({ agentId: 'agent-pan-1' }), deliver, now: () => at, log: () => {},
  } as unknown as MergeRefusalRepairDeps;
  const restore = usersHomeInUse();
  try {
    expect(await tickMergeRefusals(deps)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    restore();
  }
  await tickMergeRefusals(deps);
  expect(deliver).toHaveBeenCalledOnce();
});
