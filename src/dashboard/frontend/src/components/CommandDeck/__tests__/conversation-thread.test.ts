/**
 * PAN-7110 WI-3: the pure thread layout (FR-1 to FR-4, D-1 to D-6).
 */
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../ConversationList';
import { buildConversationTree } from '../conversation-tree';
import { layoutThread, type ArchivedChildren, type ThreadLayoutOptions, type ThreadRow } from '../conversation-thread';

let clock = Date.parse('2026-12-23T10:00:00.000Z');

function conv(id: number, extra: Partial<Conversation> = {}): Conversation {
  clock += 60_000;
  return {
    id,
    name: `c${id}`,
    title: `Title ${id}`,
    tmuxSession: `conv-c${id}`,
    status: 'ended',
    cwd: '/p',
    issueId: null,
    createdAt: new Date(clock).toISOString(),
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    parentConversationId: null,
    laneKey: null,
    ...extra,
  };
}

const successor = (id: number, parent: number, extra: Partial<Conversation> = {}) => conv(id, { parentConversationId: parent, ...extra });
const lane = (id: number, parent: number, key: string, extra: Partial<Conversation> = {}) =>
  conv(id, { parentConversationId: parent, gauntletRun: 'run', laneKey: key, laneRole: 'builder', ...extra });
const critic = (id: number, parent: number, builder: number) =>
  lane(id, parent, `judge-${builder}`, { laneRole: 'critic', criticOfConversationId: builder });

function layout(rows: Conversation[], options: Partial<ThreadLayoutOptions<Conversation>> & { open?: Record<string, boolean> } = {}): ThreadRow<Conversation>[] {
  const { open = {}, ...rest } = options;
  return layoutThread(buildConversationTree(rows)[0]!, {
    isOpen: (name, startsOpen) => open[name] ?? startsOpen,
    selectedName: null,
    showArchived: true,
    archivedOpen: new Set(),
    archivedChildren: new Map(),
    ...rest,
  });
}

/** [id-or-key, kind, indent] per row. */
const shape = (rows: ThreadRow<Conversation>[]) => rows.map((row) => [row.kind === 'member' || row.kind === 'lane' || row.kind === 'branch' ? row.conv.id : row.key, row.kind, row.indent]);

describe('layoutThread', () => {
  it('draws a chain of three successors as members on one left edge with one Latest', () => {
    const rows = layout([conv(1), successor(2, 1), successor(3, 2), successor(4, 3)]);
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'member', 0], [3, 'member', 0], [4, 'member', 0]]);
    expect(rows.filter((row) => row.latest).map((row) => row.conv.id)).toEqual([4]);
    expect(rows.map((row) => [row.level, row.lineUp, row.lineDown, row.lead])).toEqual([
      [1, false, true, 'none'], [2, true, true, 'continued'], [2, true, true, 'continued'], [2, true, false, 'continued'],
    ]);
    expect(rows.every((row) => row.inThread)).toBe(true);
    expect(rows[0]).toMatchObject({ familyStart: true, familyEnd: false, summary: '3 successors', expanded: true });
    expect(rows[3]).toMatchObject({ familyEnd: true, expanded: null, parentId: 3, parentName: 'c3', parentTitle: 'Title 3' });
  });

  it('continues the thread through the successor whose subtree holds the preferred one; the other is a side branch', () => {
    const rows = layout([conv(1), successor(2, 1), successor(3, 1), successor(4, 3, { sessionAlive: true })]);
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'branch', 1], [3, 'member', 0], [4, 'member', 0]]);
    expect(rows[1]).toMatchObject({ lead: 'side-branch', spine: true, barEnd: true, level: 2 });
    expect(rows.find((row) => row.latest)?.conv.id).toBe(4);
  });

  it('indents lanes once and critics twice, with barEnd only on the last bar row', () => {
    const rows = layout([conv(1), lane(2, 1, 'build-a'), critic(3, 1, 2), lane(4, 1, 'build-b')], { open: { c1: true } });
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'lane', 1], [3, 'lane', 2], [4, 'lane', 1]]);
    expect(rows.map((row) => row.barEnd)).toEqual([false, false, false, true]);
    expect(rows.map((row) => row.level)).toEqual([1, 2, 3, 2]);
    expect(rows.slice(1).every((row) => !row.spine && row.lead === 'none')).toBe(true);
    expect(rows[0]).toMatchObject({ inThread: false, summary: '3 lanes', expanded: true });
  });

  it('starts a group of lanes closed and summarizes what it hides', () => {
    const rows = layout([conv(1), lane(2, 1, 'a', { isWorking: true }), lane(3, 1, 'b', { laneReport: { seq: 1, at: 'x', status: 'done' } })]);
    expect(shape(rows)).toEqual([[1, 'member', 0]]);
    expect(rows[0]).toMatchObject({ expanded: false, summary: '2 lanes · 1 working · 1 reported' });
  });

  it('keeps a hidden selected successor directly after its closed member', () => {
    const rows = layout([conv(1), successor(2, 1), successor(3, 2), successor(4, 3)], { open: { c2: false }, selectedName: 'c4' });
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'member', 0], [4, 'member', 0]]);
    expect(rows[1]).toMatchObject({ expanded: false, lineDown: true, summary: '2 successors' });
    expect(rows[2]).toMatchObject({ lineUp: true, lineDown: false, expanded: null, latest: true });
  });

  it('keeps a hidden selected lane at indent 1 with barEnd', () => {
    const rows = layout([conv(1), lane(2, 1, 'a'), lane(3, 1, 'b')], { selectedName: 'c3' });
    expect(shape(rows)).toEqual([[1, 'member', 0], [3, 'lane', 1]]);
    expect(rows[1]).toMatchObject({ barEnd: true, expanded: null });
  });

  it('closing a member hides its bar and every later member', () => {
    const rows = layout([conv(1), successor(2, 1), lane(3, 2, 'a'), successor(4, 2)], { open: { c2: false } });
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'member', 0]]);
    expect(rows[1]).toMatchObject({ lineDown: false, summary: '1 successor · 1 lane' });
  });

  it('draws a successor of a lane as continued, and its successor is never Latest', () => {
    const rows = layout([conv(1), lane(2, 1, 'a'), successor(3, 2, { sessionAlive: true })], { open: { c1: true } });
    expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'lane', 1], [3, 'branch', 2]]);
    expect(rows[2]).toMatchObject({ lead: 'continued', latest: false });
    expect(rows.some((row) => row.latest)).toBe(false);
  });

  describe('archived line', () => {
    const parent = () => conv(1, { archivedChildCount: 2 });
    const archived = [conv(91), conv(92)];
    const children = (state: ArchivedChildren<Conversation>['state']) => new Map([['c1', { state, rows: state === 'ready' ? archived : [] }]]);

    it('starts a root whose only children are archived open, with the archived line closed', () => {
      const rows = layout([parent()]);
      expect(shape(rows)).toEqual([[1, 'member', 0], ['archive-1', 'archive-line', 1]]);
      expect(rows[0]).toMatchObject({ expanded: true, archivedCount: 2 });
      expect(rows[1]).toMatchObject({ expanded: false, barEnd: true, archivedCount: 2, parentName: 'c1', latest: false });
    });

    it('shows one state row while loading, when the read is missing and after an error', () => {
      for (const archivedChildren of [children('loading'), children('error'), new Map()]) {
        const rows = layout([parent()], { archivedOpen: new Set(['c1']), archivedChildren });
        expect(shape(rows)).toEqual([[1, 'member', 0], ['archive-1', 'archive-line', 1], ['archive-state-1', 'archive-state', 2]]);
        expect(rows.map((row) => row.barEnd)).toEqual([false, false, true]);
        expect(rows[2]?.level).toBe(3);
      }
    });

    it('lists the archived rows when the read is ready', () => {
      const rows = layout([parent()], { archivedOpen: new Set(['c1']), archivedChildren: children('ready') });
      expect(shape(rows)).toEqual([[1, 'member', 0], ['archive-1', 'archive-line', 1], ['archived-91', 'archived', 2], ['archived-92', 'archived', 2]]);
      expect(rows[1]?.expanded).toBe(true);
      expect(rows[3]).toMatchObject({ barEnd: true, familyEnd: true, parentId: 1 });
    });

    it('comes after lanes and side branches, and is left out when showArchived is false', () => {
      const rows = layout([conv(1, { archivedChildCount: 1 }), lane(2, 1, 'a'), successor(3, 1)], { open: { c1: true } });
      expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'lane', 1], ['archive-1', 'archive-line', 1], [3, 'member', 0]]);
      expect(rows[2]).toMatchObject({ barEnd: true, spine: true });
      const hidden = layout([parent()], { showArchived: false, archivedOpen: new Set(['c1']), archivedChildren: children('ready') });
      expect(shape(hidden)).toEqual([[1, 'member', 0]]);
      expect(hidden[0]?.expanded).toBeNull();
    });

    it('draws no archived line on a linked or vault row', () => {
      for (const origin of ['linked', 'vault'] as const) {
        const rows = layout([conv(1, { archivedChildCount: 2, origin })]);
        expect(shape(rows)).toEqual([[1, 'member', 0]]);
        expect(rows[0]?.expanded).toBeNull();
      }
    });

    it('keeps a selected archived row visible under its closed member (D-6)', () => {
      const rows = layout([conv(1, { archivedChildCount: 2 }), successor(2, 1)], {
        open: { c1: false }, selectedName: 'c92', archivedOpen: new Set(['c1']), archivedChildren: children('ready'),
      });
      expect(shape(rows)).toEqual([[1, 'member', 0], ['archived-92', 'archived', 1]]);
      expect(rows[1]).toMatchObject({ barEnd: true, parentName: 'c1' });
    });

    it('draws no selected archived row when archived rows are hidden (Favorites, D-7)', () => {
      const rows = layout([conv(1, { archivedChildCount: 2 }), successor(2, 1)], {
        open: { c1: false }, selectedName: 'c92', archivedOpen: new Set(['c1']), archivedChildren: children('ready'), showArchived: false,
      });
      expect(rows.some((row) => row.kind === 'archived')).toBe(false);
    });

    it('gives a lane with archived children its own line one level in', () => {
      const rows = layout([conv(1), lane(2, 1, 'a', { archivedChildCount: 1 })], { open: { c1: true } });
      expect(shape(rows)).toEqual([[1, 'member', 0], [2, 'lane', 1], ['archive-2', 'archive-line', 2]]);
    });
  });
});

/** The group's Latest row, with every member open. */
const latestSuccessorId = (node: Parameters<typeof layoutThread<Conversation>>[0]) =>
  layoutThread(node, { isOpen: () => true, selectedName: null, showArchived: false, archivedOpen: new Set(), archivedChildren: new Map() })
    .find((row) => row.latest)?.conv.id ?? null;

describe('Latest (D-2, D-3)', () => {
  it('selects the latest active successor deterministically without changing sibling order', () => {
    const rows = [conv(1), successor(2, 1, { sessionAlive: true }), successor(3, 1), successor(4, 1, { forkStatus: 'failed' }), lane(5, 1, 'build', { sessionAlive: true })];
    const node = buildConversationTree(rows)[0]!;
    const order = node.descendants.map(n => n.conv.id);
    expect(latestSuccessorId(node)).toBe(2);
    expect(node.descendants.map(n => n.conv.id)).toEqual(order);
    rows[1]!.sessionAlive = false;
    expect(latestSuccessorId(node)).toBe(3);
    rows[2]!.forkStatus = 'failed';
    rows[1]!.forkStatus = 'failed';
    expect(latestSuccessorId(node)).toBe(4);
  });
  it('breaks timestamp ties by numeric id and excludes critics', () => {
    const createdAt = '2026-12-15T00:00:00Z';
    const node = buildConversationTree([conv(1), successor(2, 1, { createdAt }), successor(3, 1, { createdAt }), successor(4, 1, { criticOfConversationId: 2 })])[0]!;
    expect(latestSuccessorId(node)).toBe(3);
  });
  it('is null for a detached middle successor root without successors', () => {
    const tree = buildConversationTree([conv(1), conv(2), successor(3, 2)]);
    expect(latestSuccessorId(tree[0]!)).toBeNull();
  });

  it('says when a closed member hides an unread conversation, and moves that to the row itself when it opens (PAN-7135)', () => {
    const chain = [conv(1), successor(2, 1), successor(3, 2, { unread: true })];
    const inside = (options: Parameters<typeof layout>[1]) => layout(chain, options).map((row) => [row.conv.id, row.unreadInside]);
    expect(inside({ open: { c1: false } })).toEqual([[1, true]]);
    expect(inside({ open: { c1: true, c2: false } })).toEqual([[1, false], [2, true]]);
    expect(inside({ open: { c1: true, c2: true } })).toEqual([[1, false], [2, false], [3, false]]);
    // The hidden selected row stays visible and draws its own mark.
    expect(inside({ open: { c1: false }, selectedName: 'c3' })).toEqual([[1, false], [3, false]]);
  });

  it('never counts a lane or critic as unread inside (PAN-7135)', () => {
    const rows = [conv(1), lane(2, 1, 'build-a', { unread: true }), { ...critic(3, 1, 2), unread: true }];
    expect(layout(rows, { open: { c1: false } }).map((row) => row.unreadInside)).toEqual([false]);
  });
});
