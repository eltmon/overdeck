import { describe, expect, it } from 'vitest';
import type { FeedEntryRow, FeedIssueRow } from '@overdeck/contracts';
import { buildNeedsYouItems, type NeedsYouItem as TopBarItem } from '../../../lib/selectors/needsYou';
import { buildProjectResolver } from '../../../lib/selectors/projectOf';
import type { PendingInputSubject } from '../../../lib/store';
import { agentQuestionDecisions, type Decision } from '../../../lib/useDecisions';
import { needsYouRows } from '../../flywheel/needsYouRows';
import { needsYouItems, type NeedsYouItem } from '../needsYou';

const issue = (issueId: string) => ({ kind: 'issue', key: `issue:${issueId}`, issueId }) as FeedIssueRow;
const entry = (id: string, family: FeedEntryRow['family'] = 'other') => ({ kind: 'entry', key: `entry:${id}`, family }) as FeedEntryRow;
const decision = (id: string, overrides: Partial<Decision> = {}): Decision =>
  ({ id, source: 'agent', label: id, kinds: ['askUserQuestion'], since: '', blocking: true, ...overrides });

describe('needsYouItems', () => {
  it('gives the first decision of an issue its feed row, and lists the row only once', () => {
    const items = needsYouItems([decision('a', { issueId: 'pan-1' }), decision('b', { issueId: 'PAN-1' })], [issue('PAN-1'), issue('PAN-2')]);
    expect(items.map((item) => item.key)).toEqual(['agent:a', 'agent:b', 'issue:PAN-2']);
    expect(items.map((item) => (item.kind === 'decision' ? item.issueRow?.issueId ?? null : item.kind))).toEqual(['PAN-1', null, 'issue']);
  });

  it("keeps this machine's row when only a linked machine's decision names the issue", () => {
    expect(needsYouItems([decision('@env/a', { issueId: 'PAN-1', remote: true })], [issue('PAN-1')])).toHaveLength(2);
  });

  it("keeps an issue's own row, with its Retry, beside a question from its agent (PAN-7201)", () => {
    const asked = agentQuestionDecisions([{ id: 'q-1', askerKind: 'agent', issueId: 'PAN-1', title: 'Restart PAN-1?', askedAt: '' } as never]);
    expect(needsYouItems(asked, [issue('PAN-1')]).map((item) => item.key)).toEqual(['agent:q-1', 'issue:PAN-1']);
  });

  it('drops a system row that a decision card already shows', () => {
    const disk = decision('disk-alert', { diskAlert: { level: 'critical' } as Decision['diskAlert'] });
    const bot = decision('connector-request:r1', { connectorRequest: { id: 'r1' } as Decision['connectorRequest'] });
    const rows = [entry('disk-alert:/', 'disk'), entry('connector-access-request:r1'), entry('connector-access-request:r2'), entry('memory-governor:x', 'memory')];
    expect(needsYouItems([disk, bot], rows).slice(2).map((item) => item.key)).toEqual(['entry:connector-access-request:r2', 'entry:memory-governor:x']);
    expect(needsYouItems([], rows)).toHaveLength(4);
  });

  it('drops the row of a permission request its agent already lists, and keeps one nobody lists', () => {
    const rows = [entry('permission-request:p1'), entry('permission-request:p2')];
    const permissions = { p1: { requestId: 'p1', agentId: 'agent-pan-1' }, p2: { requestId: 'p2', agentId: 'conv-9' } };
    expect(needsYouItems([decision('agent-pan-1', { kinds: ['permissionRequest'] })], rows, permissions).map((item) => item.key))
      .toEqual(['agent:agent-pan-1', 'entry:permission-request:p2']);
  });

  it('shows a permission request with an issue once: its row arrives as the issue', () => {
    const row = { ...issue('PAN-1'), stage: 'needs-you', summary: 'Permission requested: Bash.' } as FeedIssueRow;
    expect(needsYouItems([decision('agent-pan-1', { issueId: 'PAN-1', kinds: ['permissionRequest'] })], [row])).toHaveLength(1);
  });
});

describe('needsYouItems and the top bar (PAN-6848)', () => {
  const subject = (agentId: string, issueId?: string): PendingInputSubject =>
    ({ agentId, source: 'agent', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '', ...(issueId ? { issueId } : {}) });
  const none = new Set<string>();

  function topBar(subjects: PendingInputSubject[], decisions: Decision[]): TopBarItem[] {
    return buildNeedsYouItems({
      subjects,
      decisions,
      resolution: { answeredToolUseIds: none, dismissedSubjectIds: none, resolvedPlanToolUseIds: none, dismissedPlanSubjectIds: none },
      derived: {
        'PAN-1': { issueId: 'PAN-1', state: 'working', attention: 'needs-you' },
        'PAN-2': { issueId: 'PAN-2', state: 'working', attention: 'needs-you' },
        'PAN-3': { issueId: 'PAN-3', state: 'working', attention: 'needs-you' },
        'PAN-4': { issueId: 'PAN-4', state: 'working', attention: 'needs-you' },
      },
      flywheelRows: needsYouRows({
        needsYouItems: [{ text: 'PAN-2 needs a scope decision' }, { text: 'Approve the release window <https://example.com/release>' }],
      } as unknown as Parameters<typeof needsYouRows>[0]),
      issueTitles: new Map(),
      projectOf: buildProjectResolver([], []),
    });
  }

  /** The feed row a reader finds for a top-bar item. */
  function shown(item: TopBarItem, feed: readonly NeedsYouItem[]): boolean {
    return feed.some((row) =>
      (row.kind === 'counted' && row.item.key === item.key)
      || (row.kind === 'issue' && row.row.issueId === item.issueId)
      || (row.kind === 'decision' && (
        row.decision === item.decision
        || row.decision.id === item.subject?.agentId
        || row.decision.usageLimitHold?.entries.some((entry) => entry.id === item.subject?.agentId) === true)));
  }

  it('lists every item the top bar counts', () => {
    const hold = decision('usage-limit-hold', { usageLimitHold: { entries: [{ id: 'agent-held' }] } as unknown as Decision['usageLimitHold'] });
    const decisions = [decision('agent-pan-1', { issueId: 'PAN-1' }), hold, decision('disk-alert', { diskAlert: { level: 'critical' } as Decision['diskAlert'] })];
    const counted = topBar([subject('agent-pan-1', 'PAN-1'), subject('agent-held')], decisions);
    expect(new Set(counted.map((item) => item.kind))).toEqual(new Set(['pending-input', 'issue', 'flywheel', 'decision']));

    const feed = needsYouItems(decisions, [issue('PAN-3')], {}, counted);
    expect(counted.filter((item) => !shown(item, feed)).map((item) => item.key)).toEqual([]);
    // PAN-1, the held agent and PAN-3 already have a row; nothing is listed twice.
    expect(feed.map((item) => item.key)).toEqual([
      'agent:agent-pan-1', 'agent:usage-limit-hold', 'agent:disk-alert',
      'issue:PAN-4', 'flywheel:pan-2 needs a scope decision', counted.find((item) => item.target)!.key, 'issue:PAN-3',
    ]);
  });

  it('counts and lists agents held at the usage limit once, also when each has an issue (PAN-7283)', () => {
    const ids = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'];
    const hold = decision('usage-limit-hold', {
      usageLimitHold: { entries: ids.map((issueId) => ({ id: `agent-${issueId.toLowerCase()}`, issueId })) } as unknown as Decision['usageLimitHold'],
    });
    const held = ids.map((issueId): PendingInputSubject => ({ ...subject(`agent-${issueId.toLowerCase()}`, issueId), kinds: ['usageLimit'] }));
    const counted = topBar(held, [hold]);
    expect(counted.filter((item) => item.kind !== 'flywheel').map((item) => item.key)).toEqual(['decision:usage-limit-hold']);
    expect(needsYouItems([hold], [], {}, counted).filter((item) => !item.key.startsWith('flywheel:')).map((item) => item.key)).toEqual(['agent:usage-limit-hold']);
  });

  it("does not let a linked machine's decision stand for an issue the top bar counts", () => {
    const decisions = [decision('@env/agent-pan-4', { issueId: 'PAN-4', remote: true })];
    const feed = needsYouItems(decisions, [], {}, topBar([], decisions));
    expect(feed.map((item) => item.key)).toContain('issue:PAN-4');
  });
});
