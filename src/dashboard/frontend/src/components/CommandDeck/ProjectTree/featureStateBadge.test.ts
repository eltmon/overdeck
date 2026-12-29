import { describe, it, expect } from 'vitest';
import type { IssueState, SessionNode } from '@overdeck/contracts';
import { builderStanding, stalledStanding } from '../issueStanding';
import { resolveFeatureStateBadge, type FeatureStateBadgeInput } from './featureStateBadge';

function planningSession(presence: SessionNode['presence']): SessionNode {
  return {
    type: 'planning',
    sessionId: 'session-1',
    model: 'claude-sonnet-5',
    startedAt: '2026-09-25T00:00:00Z',
    duration: null,
    status: 'running',
    presence,
  } as SessionNode;
}

const EXPECTED_BY_STATE: Record<IssueState, { label: string; tone: string }> = {
  backlog: { label: 'Backlog', tone: 'rest' },
  parked: { label: 'Parked', tone: 'rest' },
  planned: { label: 'Planned, not started', tone: 'rest' },
  working: { label: 'Working', tone: 'machine' },
  'in-review': { label: 'In review', tone: 'human' },
  'changes-requested': { label: 'Changes requested', tone: 'human' },
  ready: { label: 'Ready', tone: 'human' },
  merged: { label: 'Merged', tone: 'outcome' },
  closed: { label: 'Closed', tone: 'rest' },
};

describe('resolveFeatureStateBadge', () => {
  it.each(Object.entries(EXPECTED_BY_STATE) as [IssueState, { label: string; tone: string }][])(
    'returns the §5.1 label and tone for restState %s',
    (restState, expected) => {
      // PAN-7130: "working" needs a live agent to read as the ordinary Working badge.
      const badge = resolveFeatureStateBadge({ restState, agentLive: restState === 'working' });
      expect(badge?.label).toBe(expected.label);
      expect(badge?.tone).toBe(expected.tone);
    },
  );

  it('shows Waiting for your push with the fix as its title for an operator-push wait (PAN-7128 ac2)', () => {
    const operatorPush = { status: 'push' as const, at: '2026-12-23T00:00:00Z', fix: 'Ready, waiting for your push: 1 commit(s) on feature/pan-7 in /ws.', repos: [] };
    expect(resolveFeatureStateBadge({ storeState: 'working', operatorPush })).toEqual({
      key: 'awaiting-push', label: 'Waiting for your push', tone: 'human', title: operatorPush.fix,
    });
  });

  describe('who builds the issue (PAN-7562)', () => {
    const builder = { name: 'Fix login', href: '/conv/41', hint: 'Fix login waits for an answer.', onlyLinked: false };
    const link = { text: 'Fix login', href: '/conv/41' };
    const building = builderStanding({ ...builder, kind: 'building' });
    const waiting = builderStanding({ ...builder, kind: 'waiting' });
    const stalled = stalledStanding(Date.parse('2026-12-25T12:00:00'), Date.parse('2026-12-27T12:00:00'));

    it.each([
      ['building', building, 'Building: Fix login', 'machine', link],
      ['waiting', waiting, 'Waiting: Fix login', 'rest', link],
      ['stalled', stalled, 'Stalled: no agent since Dec 25', 'rest', undefined],
    ] as const)('says it is %s in place of Unmerged commits', (key, standing, label, tone, named) => {
      const badge = resolveFeatureStateBadge({ storeState: 'working', standing });
      expect(badge).toMatchObject({ key, label, tone, title: standing.title });
      expect(badge?.link).toEqual(named);
    });

    it('comes after what the pull request asks for and before an agent start that failed', () => {
      const prOutsidePipeline = { fix: 'Request a review.' } as FeatureStateBadgeInput['prOutsidePipeline'];
      expect(resolveFeatureStateBadge({ storeState: 'working', standing: building, prOutsidePipeline })?.key).toBe('pr-outside-pipeline');
      expect(resolveFeatureStateBadge({ storeState: 'planned', standing: building, workStart: { status: 'not-started' } as FeatureStateBadgeInput['workStart'] })?.key).toBe('building');
    });

    it.each(['in-review', 'changes-requested', 'ready', 'merged', 'closed'] as const)('leaves the badge of an issue that is %s', (storeState) => {
      expect(resolveFeatureStateBadge({ storeState, standing: stalled })?.label).toBe(EXPECTED_BY_STATE[storeState].label);
    });

    // PAN-7582: only a conversation is named without a state; Stalled would name a phase nobody knows.
    it.each([
      ['building', building, 'Building: Fix login'],
      ['waiting', waiting, 'Waiting: Fix login'],
    ] as const)('names the conversation without a known state when it is %s', (key, standing, label) => {
      expect(resolveFeatureStateBadge({ standing })).toEqual(resolveFeatureStateBadge({ storeState: 'working', standing }));
      expect(resolveFeatureStateBadge({ standing })).toMatchObject({ key, label, link });
      expect(resolveFeatureStateBadge({ standing, rawTrackerState: 'open' })?.key).toBe(key);
      expect(resolveFeatureStateBadge({ standing, rawTrackerState: 'closed' })?.label).toBe('Closed');
      expect(resolveFeatureStateBadge({ standing, pipelineBucket: 'post_merge_limbo' })?.label).toBe('Merged');
    });

    it('has no badge for a stalled standing without a known state', () => {
      expect(resolveFeatureStateBadge({ standing: stalled })).toBeNull();
    });

    it('says Working for an agent of its own, which has no standing', () => {
      expect(resolveFeatureStateBadge({ storeState: 'working', agentLive: true, standing: null })?.label).toBe('Working');
    });
  });

  it('storeState wins over restState', () => {
    const badge = resolveFeatureStateBadge({ storeState: 'ready', restState: 'working' });
    expect(badge?.label).toBe('Ready');
  });

  it('shows Planning for a planned state with an active planning session', () => {
    const badge = resolveFeatureStateBadge({ restState: 'planned', sessions: [planningSession('active')] });
    expect(badge).toEqual({
      key: 'planning',
      label: 'Planning',
      tone: 'specialist',
      title: 'A planning agent is writing the plan for this issue.',
    });
  });

  it('shows Planned, not started (not Planning) once the planning session has ended', () => {
    const badge = resolveFeatureStateBadge({ restState: 'planned', sessions: [planningSession('ended')] });
    expect(badge?.label).toBe('Planned, not started');
  });

  it('falls back to Merged for a null state with pipelineBucket post_merge_limbo', () => {
    const badge = resolveFeatureStateBadge({ pipelineBucket: 'post_merge_limbo' });
    expect(badge).toEqual({
      key: 'merged-closeout',
      label: 'Merged',
      tone: 'outcome',
      title: 'Merged; close-out has not run yet.',
    });
  });

  it('falls back to Closed for a null state with a closed rawTrackerState', () => {
    const badge = resolveFeatureStateBadge({ rawTrackerState: 'Done' });
    expect(badge).toEqual({
      key: 'closed-tracker',
      label: 'Closed',
      tone: 'rest',
      title: 'The tracker issue is closed.',
    });
  });

  it('returns null with no state, bucket, tracker state or sessions', () => {
    expect(resolveFeatureStateBadge({})).toBeNull();
  });

  // PAN-4605: an outside PR overrides the plain state badge; the fix is the tooltip.
  it('shows Review never started for an outside PR, with the fix as the title', () => {
    const fix = 'PR #7 (feature/pan-1) was opened outside a pipeline workspace. Run `pan review request PAN-1`.';
    expect(resolveFeatureStateBadge({ restState: 'in-review', prOutsidePipeline: { prNumber: 7, fix } })).toEqual({
      key: 'pr-outside-pipeline',
      label: 'Review never started',
      tone: 'human',
      title: fix,
    });
  });

  it('shows In a conversation while a conversation works on the outside PR (PAN-6824)', () => {
    expect(resolveFeatureStateBadge({ restState: 'in-review', prOutsidePipeline: { prNumber: 7, fix: 'wait', workingConversation: '20261219-6193' } })).toEqual({
      key: 'pr-in-conversation',
      label: 'In a conversation',
      tone: 'machine',
      title: 'wait',
    });
  });

  // PAN-4399: a work-start read overrides the plain state badge, since the
  // operator needs to know the auto-start itself is the story, not "Working".
  it('shows Work agent not started for a not-started workStart', () => {
    const badge = resolveFeatureStateBadge({
      restState: 'working',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z', error: 'gave up' },
    });
    expect(badge).toEqual({
      key: 'work-not-started',
      label: 'Work agent not started',
      tone: 'human',
      title: 'Planning finished but the work agent never started. Start it from Needs you or run pan start.',
    });
  });

  it('shows Work start retrying for a retrying workStart', () => {
    const badge = resolveFeatureStateBadge({
      restState: 'working',
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
    });
    expect(badge).toEqual({
      key: 'work-start-retrying',
      label: 'Work start retrying',
      tone: 'machine',
      title: 'The automatic work-agent start was refused and is being retried.',
    });
  });

  it('shows the ordinary Working badge when workStart is absent and the agent is live', () => {
    const badge = resolveFeatureStateBadge({ restState: 'working', agentLive: true });
    expect(badge?.label).toBe('Working');
  });

  // PAN-7130: "working" with no live pane is a branch ahead of main with no
  // agent running it, never the ordinary Working badge.
  describe('(ac1) working without a live agent', () => {
    it('returns the unmerged-commits key and label', () => {
      const badge = resolveFeatureStateBadge({ restState: 'working' });
      expect(badge).toEqual({
        key: 'unmerged-commits',
        label: 'Unmerged commits',
        tone: 'rest',
        title: 'The branch has commits that are not on main, and no agent is running.',
      });
    });

    it('also applies when storeState (not restState) carries working', () => {
      const badge = resolveFeatureStateBadge({ storeState: 'working' });
      expect(badge?.key).toBe('unmerged-commits');
    });
  });

  // PAN-7130 ac2: with a live agent, the ordinary Working badge returns.
  it('(ac2) returns the Working label when agentLive is true', () => {
    const badge = resolveFeatureStateBadge({ restState: 'working', agentLive: true });
    expect(badge).toEqual({ key: 'working', label: 'Working', tone: 'machine', title: 'A work agent owns this issue.' });
  });

  // PAN-4210, review non-blocking #3: a frozen Deacon holds the retry, so the
  // badge must say so instead of claiming an active retry is in flight.
  it('shows Work start held for a retrying workStart held by a frozen Deacon', () => {
    const badge = resolveFeatureStateBadge({
      restState: 'working',
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z', held: true },
    });
    expect(badge).toEqual({
      key: 'work-start-held',
      label: 'Work start held',
      tone: 'machine',
      title: 'The automatic work-agent start is deferred and held while the Deacon is frozen — unfreeze it, or run pan start.',
    });
  });

  it('never returns the label Allocated', () => {
    const inputs: FeatureStateBadgeInput[] = [
      ...(Object.keys(EXPECTED_BY_STATE) as IssueState[]).map((restState) => ({ restState })),
      { storeState: 'ready', restState: 'working' },
      { restState: 'planned', sessions: [planningSession('active')] },
      { restState: 'planned', sessions: [planningSession('ended')] },
      { pipelineBucket: 'post_merge_limbo' },
      { rawTrackerState: 'Done' },
      {},
    ];
    for (const input of inputs) {
      expect(resolveFeatureStateBadge(input)?.label).not.toBe('Allocated');
    }
  });
});
