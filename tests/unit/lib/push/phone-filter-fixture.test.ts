/**
 * PAN-6649 WI-1: the shared phone notification filter fixture. Every case is checked against the
 * server-side rule (`notificationAllowed`), and every real server emitter's (kind, tag prefix,
 * category) is checked against the fixture, so the fixture stays a faithful cross-section of what
 * the phone's Swift-side filter (OverdeckPush `NotificationFilter`) must also decide the same way.
 */
import { notificationAllowed, parsePhoneNotificationPreferences } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { diskAlertPush, diskAlertThresholds } from '../../../../src/lib/disk-alert.js';
import { edgeNotificationFromEvent, pendingItemsFromConversationRow, toNotification } from '../../../../src/lib/push/classify.js';
import type { NeedsYouNotification } from '../../../../src/lib/push/types.js';
import fixture from '../../../fixtures/phone-push/filter-cases.json';

interface FilterCase {
  name: string;
  prefs: unknown;
  kind: string;
  tag: string;
  category: string;
  now: string;
  allowed: boolean;
}

const cases = fixture.cases as FilterCase[];

/** Text up to and including the first `:`, or the whole tag when it has none (WI-1 coverage rule). */
function tagPrefix(tag: string): string {
  const i = tag.indexOf(':');
  return i === -1 ? tag : tag.slice(0, i + 1);
}

function coveredBy(n: Pick<NeedsYouNotification, 'kind' | 'tag' | 'category'>): FilterCase | undefined {
  const prefix = tagPrefix(n.tag);
  return cases.find((c) => c.kind === n.kind && c.category === n.category && tagPrefix(c.tag) === prefix);
}

describe('phone notification filter fixture (PAN-6649 WI-1)', () => {
  it('decides every case the way notificationAllowed does', () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const prefs = parsePhoneNotificationPreferences(c.prefs);
      const allowed = notificationAllowed(prefs, c.category as Parameters<typeof notificationAllowed>[1], Date.parse(c.now));
      expect(allowed, `case "${c.name}"`).toBe(c.allowed);
    }
  });

  it("covers every server emitter's kind, tag prefix and category", () => {
    const now = '2026-12-18T12:00:00.000Z';

    const row = {
      name: 'conv-1',
      issueId: 'PAN-1',
      pendingAskUserQuestion: { toolUseId: 'toolu_01', askedAt: now, questions: [{ question: 'Deploy now?' }] },
      pendingProposedPlan: { toolUseId: 'toolu_06', askedAt: now, plan: 'Do the thing' },
      pendingPermission: { signature: 'sig-1', since: now },
    };
    const { items } = pendingItemsFromConversationRow(row);
    const fromRow = items.map((item) => toNotification(item, { includePreview: false, now }));

    const deadAgent = edgeNotificationFromEvent({
      type: 'agent.heartbeat_dead',
      timestamp: now,
      payload: { agentId: 'agent-1', issueId: 'PAN-1' },
    });
    const mergeCompleted = edgeNotificationFromEvent({
      type: 'pipeline.journal',
      timestamp: now,
      payload: { issueId: 'PAN-1', entry: { type: 'merge.completed', at: now } },
    });
    const mergeFailed = edgeNotificationFromEvent({
      type: 'pipeline.journal',
      timestamp: now,
      payload: { issueId: 'PAN-1', entry: { type: 'merge.failed', at: now } },
    });
    expect(deadAgent).not.toBeNull();
    expect(mergeCompleted).not.toBeNull();
    expect(mergeFailed).not.toBeNull();

    const disk = diskAlertPush('warning', 1 * 1024 ** 3, diskAlertThresholds({ diskWarnGb: 10, diskCriticalGb: 5 }), '/home/user', now);

    const summary: Pick<NeedsYouNotification, 'kind' | 'tag' | 'category'> = { kind: 'summary', tag: 'summary', category: 'summary' };
    const test: Pick<NeedsYouNotification, 'kind' | 'tag' | 'category'> = { kind: 'test', tag: 'test', category: 'test' };

    const emitters = [...fromRow, deadAgent!, mergeCompleted!, mergeFailed!, disk, summary, test];
    for (const n of emitters) {
      const match = coveredBy(n);
      expect(match, `no fixture case covers kind=${n.kind} tag=${n.tag} category=${n.category}`).toBeDefined();
    }
  });
});
