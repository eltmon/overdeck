/** PAN-4639 WI-4: pure triage helpers — section placement, snooze presets, wake label. */
import { describe, expect, it } from 'vitest';

import type { ConversationTreeNode } from '../conversation-tree';
import {
  type TriageConversation,
  SECTION_ORDER,
  formatSnoozeWake,
  groupNeedsYou,
  isSnoozed,
  partitionConversationSections,
  sectionOf,
  settledText,
  snoozePresets,
} from '../conversation-triage';

let nextId = 1;

function conv(extra: Partial<TriageConversation> = {}): TriageConversation {
  const id = nextId++;
  return {
    id,
    createdAt: new Date(2026, 9, 1, 10, 0, 0).toISOString(),
    sessionAlive: false,
    ...extra,
  };
}

function node(conversation: TriageConversation, descendants: ConversationTreeNode<TriageConversation>[] = []): ConversationTreeNode<TriageConversation> {
  return { conv: conversation, depth: 0, naturalDepth: 0, descendants, orphanOf: null, flattenedFrom: null, criticOf: null };
}

function descendant(conversation: TriageConversation): ConversationTreeNode<TriageConversation> {
  return { conv: conversation, depth: 1, naturalDepth: 1, descendants: [], orphanOf: null, flattenedFrom: null, criticOf: null };
}

const NOW = Date.parse('2026-10-05T12:00:00.000Z'); // a Monday

describe('isSnoozed', () => {
  it('is true only for a future, parseable snoozedUntil', () => {
    expect(isSnoozed(conv({ snoozedUntil: new Date(NOW + 1000).toISOString() }), NOW)).toBe(true);
    expect(isSnoozed(conv({ snoozedUntil: new Date(NOW - 1000).toISOString() }), NOW)).toBe(false);
    expect(isSnoozed(conv({ snoozedUntil: null }), NOW)).toBe(false);
    expect(isSnoozed(conv(), NOW)).toBe(false);
  });
});

describe('groupNeedsYou', () => {
  it('is true when the root has a pending input', () => {
    expect(groupNeedsYou(node(conv({ pendingInputCount: 1 })))).toBe(true);
  });

  it('is true when a descendant has a pending input, even with a quiet root', () => {
    expect(groupNeedsYou(node(conv(), [descendant(conv({ pendingInputCount: 1 }))]))).toBe(true);
  });

  it('is true when a lane under a quiet root has an unsent first message (PAN-7006)', () => {
    expect(groupNeedsYou(node(conv(), [descendant(conv({ firstMessageUnsent: true }))]))).toBe(true);
  });

  it('is false when neither the root nor any descendant has a pending input', () => {
    expect(groupNeedsYou(node(conv(), [descendant(conv())]))).toBe(false);
  });
});

describe('sectionOf / partitionConversationSections (D6, D9, triage-helpers.ac1, ac2)', () => {
  it('a settled root with a descendant that needs you still lands in needsYou', () => {
    const settledRoot = node(conv({ settledAt: '2026-10-01T00:00:00.000Z' }), [descendant(conv({ pendingInputCount: 1 }))]);
    expect(sectionOf(settledRoot, NOW)).toBe('needsYou');
  });

  it('a snoozed root with a descendant that needs you still lands in needsYou', () => {
    const snoozedRoot = node(conv({ snoozedUntil: new Date(NOW + 1000).toISOString() }), [descendant(conv({ pendingInputCount: 1 }))]);
    expect(sectionOf(snoozedRoot, NOW)).toBe('needsYou');
  });

  it('a root snoozed until a future time lands in snoozed', () => {
    expect(sectionOf(node(conv({ snoozedUntil: new Date(NOW + 1000).toISOString() })), NOW)).toBe('snoozed');
  });

  it('a root whose wake time has passed lands in inbox, not snoozed', () => {
    expect(sectionOf(node(conv({ snoozedUntil: new Date(NOW - 1000).toISOString() })), NOW)).toBe('inbox');
  });

  it('a settled root with no pending input lands in settled', () => {
    expect(sectionOf(node(conv({ settledAt: '2026-10-01T00:00:00.000Z' })), NOW)).toBe('settled');
  });

  it('an untouched root lands in inbox', () => {
    expect(sectionOf(node(conv()), NOW)).toBe('inbox');
  });

  it('partitions into all four sections in SECTION_ORDER, empty ones included', () => {
    const sections = partitionConversationSections([node(conv())], NOW);
    expect(sections.map((s) => s.id)).toEqual(SECTION_ORDER);
    expect(sections.find((s) => s.id === 'needsYou')?.nodes).toEqual([]);
  });

  it('orders snoozed roots by soonest wake first', () => {
    const later = node(conv({ snoozedUntil: new Date(NOW + 10_000).toISOString() }));
    const sooner = node(conv({ snoozedUntil: new Date(NOW + 1_000).toISOString() }));
    const sections = partitionConversationSections([later, sooner], NOW);
    const snoozed = sections.find((s) => s.id === 'snoozed')!.nodes;
    expect(snoozed.map((n) => n.conv.id)).toEqual([sooner.conv.id, later.conv.id]);
  });

  it('orders settled roots by newest settledAt first', () => {
    const older = node(conv({ settledAt: '2026-09-01T00:00:00.000Z' }));
    const newer = node(conv({ settledAt: '2026-10-01T00:00:00.000Z' }));
    const sections = partitionConversationSections([older, newer], NOW);
    const settled = sections.find((s) => s.id === 'settled')!.nodes;
    expect(settled.map((n) => n.conv.id)).toEqual([newer.conv.id, older.conv.id]);
  });

  it('keeps needsYou and inbox in input order', () => {
    const first = node(conv({ pendingInputCount: 1 }));
    const second = node(conv({ pendingInputCount: 1 }));
    const sections = partitionConversationSections([second, first], NOW);
    const needsYou = sections.find((s) => s.id === 'needsYou')!.nodes;
    expect(needsYou.map((n) => n.conv.id)).toEqual([second.conv.id, first.conv.id]);
  });
});

describe('a root held under the mouse (PAN-7712)', () => {
  it('stays in Settled at its old place after it woke, also when it needs you', () => {
    const newer = node(conv({ settledAt: '2026-10-03T00:00:00.000Z' }));
    const older = node(conv({ settledAt: '2026-10-01T00:00:00.000Z' }));
    for (const extra of [{}, { pendingInputCount: 1 }]) {
      const woken = node(conv({ settledAt: null, ...extra }));
      const sections = partitionConversationSections([woken, older, newer], NOW, { id: woken.conv.id, settledAt: '2026-10-02T00:00:00.000Z' });
      expect(sections.find((s) => s.id === 'settled')!.nodes).toEqual([newer, woken, older]);
      expect(sections.filter((s) => s.id !== 'settled').flatMap((s) => s.nodes)).toEqual([]);
    }
  });
});

describe('settledText (PAN-7712)', () => {
  const now = new Date(2026, 11, 28, 9, 0, 0);
  const at = (...args: [number, number, number, number, number]) => new Date(...args).toISOString();
  const today = at(2026, 11, 28, 6, 46);
  const pr = (state: 'merged' | 'closed') => ({ number: 7693, url: 'https://x/7693', state });

  it.each<[string, Partial<TriageConversation>, string]>([
    ['a merge', { settledAt: today, settleReason: 'merge', settledPullRequest: pr('merged') }, 'Settled 06:46, #7693 merged'],
    ['a closed pull request', { settledAt: today, settleReason: 'merge', settledPullRequest: pr('closed') }, 'Settled 06:46, #7693 closed'],
    ['a pull request that is not known', { settledAt: today, settleReason: 'merge', settledPullRequest: null }, 'Settled 06:46, pull request finished'],
    ['the user', { settledAt: today, settleReason: 'manual' }, 'Settled 06:46 by hand'],
    ['no activity', { settledAt: today, settleReason: 'idle' }, 'Settled 06:46, no activity'],
    ['yesterday', { settledAt: at(2026, 11, 27, 18, 46), settleReason: 'manual' }, 'Settled yesterday 18:46 by hand'],
    ['an older day', { settledAt: at(2026, 11, 24, 18, 46), settleReason: 'idle' }, 'Settled Dec 24, no activity'],
    ['another year', { settledAt: at(2025, 11, 24, 18, 46), settleReason: 'merge', settledPullRequest: pr('merged') }, 'Settled Dec 24, 2025, #7693 merged'],
  ])('%s', (_name, extra, text) => {
    expect(settledText(conv(extra), now)).toBe(text);
  });

  it('is null for a conversation that is not settled', () => {
    expect(settledText(conv({ settledAt: null }), now)).toBeNull();
  });
});

describe('snoozePresets (D12, triage-helpers.ac3)', () => {
  it('returns hour, evening, tomorrow and nextWeek at 10:00 local', () => {
    const now = new Date(2026, 9, 6, 10, 0, 0); // Tuesday 10:00
    const presets = snoozePresets(now);
    expect(presets.map((p) => p.id)).toEqual(['hour', 'evening', 'tomorrow', 'nextWeek']);

    const hour = presets.find((p) => p.id === 'hour')!;
    expect(hour.until.getTime()).toBe(now.getTime() + 60 * 60 * 1000);

    const evening = presets.find((p) => p.id === 'evening')!;
    expect(evening.until).toEqual(new Date(2026, 9, 6, 18, 0, 0, 0));

    const tomorrow = presets.find((p) => p.id === 'tomorrow')!;
    expect(tomorrow.until).toEqual(new Date(2026, 9, 7, 9, 0, 0, 0));

    const nextWeek = presets.find((p) => p.id === 'nextWeek')!;
    expect(nextWeek.until).toEqual(new Date(2026, 9, 12, 9, 0, 0, 0)); // next Monday
  });

  it('omits evening at 17:30', () => {
    const now = new Date(2026, 9, 6, 17, 30, 0);
    const presets = snoozePresets(now);
    expect(presets.map((p) => p.id)).toEqual(['hour', 'tomorrow', 'nextWeek']);
  });

  it('on a Monday, nextWeek is the following Monday 09:00', () => {
    const monday = new Date(2026, 9, 5, 10, 0, 0); // a Monday
    const presets = snoozePresets(monday);
    const nextWeek = presets.find((p) => p.id === 'nextWeek')!;
    expect(nextWeek.until).toEqual(new Date(2026, 9, 12, 9, 0, 0, 0));
  });
});

describe('formatSnoozeWake (D13, triage-helpers.ac4)', () => {
  const now = new Date(2026, 9, 6, 10, 0, 0); // Tuesday

  it('formats later today as "back today HH:MM"', () => {
    expect(formatSnoozeWake(new Date(2026, 9, 6, 18, 30).toISOString(), now)).toBe('back today 18:30');
  });

  it('formats the next calendar day as "back tomorrow HH:MM"', () => {
    expect(formatSnoozeWake(new Date(2026, 9, 7, 9, 0).toISOString(), now)).toBe('back tomorrow 09:00');
  });

  it('formats 2-6 days out as "back <Ddd> HH:MM"', () => {
    expect(formatSnoozeWake(new Date(2026, 9, 9, 9, 0).toISOString(), now)).toBe('back Fri 09:00');
  });

  it('formats 7+ days out as "back <Mmm> <D> HH:MM"', () => {
    expect(formatSnoozeWake(new Date(2026, 9, 13, 9, 0).toISOString(), now)).toBe('back Oct 13 09:00');
  });
});
