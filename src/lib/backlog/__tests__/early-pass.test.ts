/**
 * PAN-7460: when an automatic sequencer pass runs before the 4-hour pause ends.
 * The pickup rules are real; the start-selection input and the issue read model
 * are given.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ load: vi.fn(), issues: vi.fn(), isBeingRead: vi.fn() }));
vi.mock('../pickup-input.js', () => ({ loadStartSelectionInput: mocks.load }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: mocks.issues, ticketReads: { isBeingRead: mocks.isBeingRead } }),
}));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: (ref: string) =>
    (ref.startsWith('PAN-') ? { projectKey: 'overdeck', projectName: 'overdeck', projectPath: '/srv/overdeck' } : null),
}));

import { earlyPassReason, noteAutomaticPassStarted, resetEarlyPassForTests } from '../early-pass.js';

interface Facts {
  /** Ranked issues. */
  ranked?: string[];
  labels?: Record<string, string[]>;
  workspaces?: string[];
  slots?: number;
  autoPickupBacklog?: boolean;
  /** Enforced `unblocks` edges, blocker first. */
  edges?: Array<[string, string]>;
  book?: { items: string[]; allows: () => boolean };
  sequence?: 'ok' | 'absent' | 'invalid';
}

/** An issue pickup may start: ready, planned and released. */
const STARTABLE = ['ready', 'released'];

function facts(f: Facts = {}): void {
  const nodes = (f.ranked ?? []).map((issue, i) => ({ issue, rank: i + 1, size: 'S', gate: 'auto', zones: [] }));
  const edges = (f.edges ?? []).map(([from, to]) => ({ from, to, type: 'unblocks', source: 'operator', confidence: 1 }));
  const inPipeline = (id: string) => (f.workspaces ?? []).includes(id);
  mocks.load.mockResolvedValue({
    sequence: f.sequence ?? 'ok',
    input: {
      doc: { nodes, edges, zones: [] },
      lk: { labels: (id: string) => f.labels?.[id] ?? [], isPlanned: () => true, isInPipeline: inPipeline },
      slots: f.slots ?? 4,
      autoPickupBacklog: f.autoPickupBacklog ?? false,
      activeBookMembership: new Set<string>(),
      ...(f.book ? { book: f.book } : {}),
    },
  });
}

/** Read-model issues; the ranked and the unranked ones come from the same list. */
function tracker(...issues: Array<Record<string, unknown>>): void {
  mocks.issues.mockReturnValue(issues.map((issue) => ({ title: 'T', canonicalStatus: 'open', labels: [], ...issue })));
}

const reason = () => earlyPassReason('overdeck', '/srv/overdeck');

beforeEach(() => {
  resetEarlyPassForTests();
  mocks.load.mockReset();
  mocks.isBeingRead.mockReset().mockReturnValue(false);
  mocks.issues.mockReset().mockReturnValue([]);
});

describe('urgent new issue', () => {
  // A startable ranked issue keeps the "nothing to start" rules out of these cases.
  const busy = { ranked: ['PAN-1'], labels: { 'PAN-1': STARTABLE } };

  it.each([
    ['priority 1', { priority: 1 }],
    ['priority 2', { priority: 2 }],
    ['blocks-main', { labels: ['blocks-main'] }],
    ['critical', { labels: ['Critical'] }],
    ['urgent', { labels: ['urgent'] }],
    ['p0', { labels: ['P0'] }],
    ['p1', { labels: ['p1'] }],
    ['p2', { labels: ['P2'] }],
  ])('is a reason: unranked with %s', async (_what, fields) => {
    facts(busy);
    tracker({ identifier: 'PAN-9', ...fields });
    expect(await reason()).toBe('urgent-issue');
  });

  it.each([
    ['priority 3', { priority: 3 }],
    ['priority 0, no priority in Linear', { priority: 0 }],
    ['an ordinary label', { labels: ['bug'] }],
  ])('is no reason: unranked with %s', async (_what, fields) => {
    facts(busy);
    tracker({ identifier: 'PAN-9', ...fields });
    expect(await reason()).toBeNull();
  });

  it('is no reason once the issue is ranked', async () => {
    facts({ ...busy, ranked: ['PAN-1', 'PAN-9'] });
    tracker({ identifier: 'PAN-9', priority: 1 });
    expect(await reason()).toBeNull();
  });

  it.each([
    ['parked', { labels: { 'PAN-9': ['parked'] } }],
    ['vetoed', { labels: { 'PAN-9': ['vetoed'] } }],
    ['in the pipeline', { workspaces: ['PAN-9'] }],
  ])('is no reason: %s', async (_what, extra) => {
    facts({ ...busy, ...extra, labels: { ...busy.labels, ...('labels' in extra ? extra.labels : {}) } });
    tracker({ identifier: 'PAN-9', priority: 1 });
    expect(await reason()).toBeNull();
  });

  it('is no reason for another project, or a closed issue', async () => {
    facts(busy);
    tracker({ identifier: 'MIN-9', priority: 1 }, { identifier: 'PAN-8', priority: 1, canonicalStatus: 'done' });
    expect(await reason()).toBeNull();
  });
});

describe('nothing left to start that a pass can fill', () => {
  const unranked = () => tracker({ identifier: 'PAN-9', labels: STARTABLE });
  const labels = { 'PAN-9': STARTABLE };

  it('is a reason when an unranked issue passes the pickup gate', async () => {
    facts({ labels });
    unranked();
    expect(await reason()).toBe('nothing-to-start');
  });

  it('takes the blanket release of auto-pickup as the release', async () => {
    facts({ labels: { 'PAN-9': ['ready'] }, autoPickupBacklog: true });
    unranked();
    expect(await reason()).toBe('nothing-to-start');
  });

  it('is no reason when the unranked issue does not pass the pickup gate', async () => {
    facts({ labels: { 'PAN-9': ['ready'] } });
    unranked();
    expect(await reason()).toBeNull();
  });

  it('is no reason while something can start', async () => {
    facts({ ranked: ['PAN-1'], labels: { ...labels, 'PAN-1': STARTABLE } });
    unranked();
    expect(await reason()).toBeNull();
  });

  it('is no reason while an issue waits for a slot', async () => {
    facts({ ranked: ['PAN-1'], slots: 0, labels: { ...labels, 'PAN-1': STARTABLE } });
    unranked();
    expect(await reason()).toBeNull();
  });
});

describe('the list ran out', () => {
  const candidate = () => facts({ ranked: ['PAN-1'], labels: { 'PAN-1': STARTABLE } });
  const empty = () => facts({ ranked: ['PAN-1'], labels: { 'PAN-1': STARTABLE }, workspaces: ['PAN-1'] });

  it('is no reason before a check in this process saw a candidate', async () => {
    empty();
    expect(await reason()).toBeNull();
  });

  it('is a reason after a check saw one, until a pass starts', async () => {
    candidate();
    expect(await reason()).toBeNull();
    empty();
    expect(await reason()).toBe('nothing-to-start');
    // A spawn skipped as unchanged notes nothing, so the reason stands.
    expect(await reason()).toBe('nothing-to-start');

    noteAutomaticPassStarted('overdeck');
    expect(await reason()).toBeNull();

    candidate();
    expect(await reason()).toBeNull();
    empty();
    expect(await reason()).toBe('nothing-to-start');
  });

  it('keeps one project apart from another', async () => {
    candidate();
    await reason();
    empty();
    expect(await earlyPassReason('mind-your-now', '/srv/myn')).toBeNull();
  });

  it('has not run out while an issue waits for the one before it', async () => {
    candidate();
    await reason();
    // PAN-1 is in flight and PAN-2 waits for it.
    facts({
      ranked: ['PAN-1', 'PAN-2'], workspaces: ['PAN-1'], edges: [['PAN-1', 'PAN-2']],
      labels: { 'PAN-1': STARTABLE, 'PAN-2': STARTABLE },
    });
    expect(await reason()).toBeNull();
  });

  it('has not run out while the order book holds an item its lane holds back', async () => {
    candidate();
    await reason();
    facts({ book: { items: ['PAN-5'], allows: () => false } });
    expect(await reason()).toBeNull();
  });

  it('counts an order-book item as a candidate seen', async () => {
    facts({ book: { items: ['PAN-5'], allows: () => false } });
    await reason();
    empty();
    expect(await reason()).toBe('nothing-to-start');
  });
});

it('gives no reason while the tickets of the project are being read (PAN-7682)', async () => {
  facts({ ranked: ['PAN-1'], labels: { 'PAN-1': STARTABLE } });
  tracker({ identifier: 'PAN-9', priority: 1 });
  mocks.isBeingRead.mockImplementation((key: string) => key === 'overdeck');
  expect(await reason()).toBeNull();
  mocks.isBeingRead.mockReturnValue(false);
  expect(await reason()).toBe('urgent-issue');
});

describe('without a readable sequence', () => {
  it.each(['absent', 'invalid'] as const)('gives no reason when the sequence is %s', async (sequence) => {
    facts({ sequence });
    tracker({ identifier: 'PAN-9', priority: 1, labels: STARTABLE });
    expect(await reason()).toBeNull();
  });
});
