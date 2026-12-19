import { describe, expect, it } from 'vitest';
import type { FeedEntryRow, FeedIssueRow } from '@overdeck/contracts';
import type { Decision } from '../../../lib/useDecisions';
import { needsYouItems } from '../needsYou';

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
