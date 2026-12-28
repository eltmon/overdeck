/**
 * PAN-6944 orders-pickup-index: autonomous work dispatch indexes the current
 * order book of every book owner by qualified issue. A book of one project can
 * schedule an issue whose home is another project: dispatch starts it in that
 * home, judges prerequisites, posture and lane against the owning book, and
 * the issue occupies that one book's lane. Two current books holding one issue
 * block pickup. The start project is the one the order-book PRD lookup uses.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READY_LABEL, RELEASED_LABEL } from '../../../../src/lib/backlog/pickup.js';
import type { ProjectConfig, ProjectsConfig } from '../../../../src/lib/projects.js';

const { config } = vi.hoisted(() => ({ config: { projects: {} } as ProjectsConfig }));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    getProjectSync: (key: string) => config.projects[key] ?? null,
    listProjectsSync: () => Object.entries(config.projects).map(([key, value]) => ({ key, config: value })),
    resolveProjectFromIssueSync: (issueId: string, labels: string[] = []) =>
      actual.resolveProjectFromIssueSync(issueId, labels, config),
  };
});

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
  startSharedIssueService: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
}));

import {
  clearAutonomousWorkDispatchCaches,
  decideAutonomousWorkDispatch,
  gatherAutonomousWorkDispatchInput,
  type AutonomousWorkDispatchDeps,
} from '../../../../src/lib/cloister/autonomous-work-dispatch.js';
import { activeOrderBookIndex, activeOrderBookIssues, type OrderBookOwner } from '../../../../src/lib/cloister/flywheel.js';
import { createOrderIssueSources } from '../../../../src/dashboard/server/services/order-issue-sources.js';
import { evaluateOrderDispatchEligibility } from '../../../../src/lib/orders/eligibility.js';
import { orderWorkProjectOf } from '../../../../src/lib/orders/issue-sources.js';
import type { OrderIssueLookup } from '../../../../src/lib/orders/types.js';
import { orderHomeRefs, orderPinnedHomes } from '../../../../src/lib/orders/validate.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../../src/lib/projects.js';
import { issueMembersPath } from '../../../../src/lib/workspace-manager/issue-members.js';

const at = '2026-12-20T12:00:00.000Z';
const tempRoots: string[] = [];
const memberRecords: string[] = [];
const roots = new Map<string, string>();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

/** Register projects in `projects.yaml` order; the first to claim a prefix runs its issues. */
function register(entries: Array<[key: string, prefix: string]>): void {
  config.projects = {};
  for (const [key, prefix] of entries) {
    const path = tempDir(`pan-6944-${key}-`);
    roots.set(key, path);
    config.projects[key] = { name: key[0]!.toUpperCase() + key.slice(1), path, issue_prefix: prefix } as ProjectConfig;
  }
}

function writeMembers(issue: string, home: string, keys: string[]): void {
  const member = (key: string) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'abc123', targetBranch: 'main', state: 'ready' as const });
  writeFile(issueMembersPath(issue), JSON.stringify({ version: 1, issue, home, members: keys.map(member) }));
  memberRecords.push(issue);
}

type Item = OrderBook['items'][number];
function item(issue: string, order: number, extra: Partial<Item> = {}): Item {
  return { issue, lane: 'A', order, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...extra };
}

/** Write `owner`'s only order book, status running. */
function writeBook(owner: string, items: Item[], laneAConcurrency = 1): OrderBook {
  const book: OrderBook = {
    id: `2026-12-20-${owner}`,
    name: owner,
    status: 'running',
    settings: { laneAConcurrency, posture: 'open' },
    items,
    createdAt: at,
    updatedAt: at,
  };
  const ordersDir = join(roots.get(owner)!, '.pan', 'orders');
  writeFile(join(ordersDir, `${book.id}.json`), JSON.stringify(book));
  writeFile(join(ordersDir, 'index.json'), JSON.stringify([{ id: book.id, name: book.name, status: book.status, updatedAt: at }]));
  return book;
}

// PAN-7353: the start door reads an open prerequisite live; no test reaches a tracker or a forge.
vi.mock('../../../../src/dashboard/server/services/issue-title-fallback.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/services/issue-title-fallback.js')>()),
  readIssueNow: async () => ({ state: 'open', labels: [], title: '' }),
}));
vi.mock('../../../../src/lib/orders/merge-landing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/orders/merge-landing.js')>()),
  readMergeLanding: async () => null,
}));

let closed = new Set<string>();
const issueLookup: OrderIssueLookup = (ids) =>
  new Map(ids.map((id) => [id.toUpperCase(), { issue: id.toUpperCase(), open: !closed.has(id.toUpperCase()), parked: false }]));

function deps(extra: Partial<AutonomousWorkDispatchDeps> & { owners?: () => readonly OrderBookOwner[]; labels?: string[] } = {}): AutonomousWorkDispatchDeps {
  const { owners, labels = [READY_LABEL], ...rest } = extra;
  return {
    getIssues: () => [...closed, 'SVC-42', 'SVC-43', 'SVC-50', 'LIB-7', 'LIB-8'].map((identifier) => ({ identifier, labels })),
    findPlannedState: async () => ({ status: 'active', itemCount: 2 }),
    isAutoPickupBacklog: () => false,
    readAutoSpawnConsent: () => false,
    // The project's own book, read from its `.pan/` as the order routes read it.
    activeBookIssues: (root) => activeOrderBookIssues(root, { issueLookup }),
    activeBookIndex: () => activeOrderBookIndex({ issueLookup, ...(owners ? { owners } : {}) }),
    inFlightIssues: () => new Set(),
    hasActiveConversation: async () => false,
    pickupHold: async () => null,
    ...rest,
  };
}

const decide = async (issueId: string, extra: Parameters<typeof deps>[0] = {}) =>
  decideAutonomousWorkDispatch(await gatherAutonomousWorkDispatchInput(issueId, deps(extra)));

beforeEach(() => {
  clearAutonomousWorkDispatchCaches();
  closed = new Set();
});

afterEach(() => {
  while (memberRecords.length) rmSync(issueMembersPath(memberRecords.pop()!), { force: true });
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true });
  roots.clear();
  config.projects = {};
});

describe('PAN-6944 orders-pickup-index: dispatch reads every book owner', () => {
  it('foreign prerequisite holds its lane consumer', async () => {
    register([['library', 'LIB'], ['service', 'SVC'], ['deploy', 'DEP']]);
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const library = writeBook('library', [item('LIB-7', 1), item('SVC-42', 2, { prereqs: ['LIB-7'] }), item('LIB-8', 3)]);
    const service = writeBook('service', [item('SVC-50', 1)]);

    // LIB-7 is open: the library book holds SVC-42 back, and SVC-42 takes no lane slot.
    const held = await decide('SVC-42');
    expect(held).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(held.allow === false && held.reason).toContain('prerequisite LIB-7');
    expect(held.allow === false && held.reason).toContain(library.id);

    // LIB-7 landed: SVC-42 starts in its home project and charges the library book's lane.
    closed = new Set(['LIB-7']);
    clearAutonomousWorkDispatchCaches();
    expect(await decide('SVC-42')).toEqual({
      allow: true,
      releaseSource: 'active-order-book',
      startProject: 'service',
      chargedBook: { owner: 'library', bookId: library.id, lane: 'A' },
    });

    // Charged once: one book holds SVC-42, and while it runs it fills library's only Lane A slot, not service's.
    const index = await activeOrderBookIndex({ issueLookup });
    expect(index.byIssue.get('SVC-42')?.map((entry) => entry.owner)).toEqual(['library']);
    const inFlight = new Set(['SVC-42']);
    const libraryEntry = index.byIssue.get('LIB-8')![0]!;
    expect(evaluateOrderDispatchEligibility({ book: libraryEntry.book, progress: libraryEntry.progress, issueId: 'LIB-8', inFlightIssues: inFlight }))
      .toMatchObject({ eligible: false, code: 'lane-a-full' });
    const serviceEntry = index.byIssue.get('SVC-50')![0]!;
    expect(serviceEntry.book.id).toBe(service.id);
    expect(evaluateOrderDispatchEligibility({ book: serviceEntry.book, progress: serviceEntry.progress, issueId: 'SVC-50', inFlightIssues: inFlight }))
      .toMatchObject({ eligible: true });

    // A library item in flight fills the lane SVC-42 needs, so the book holds SVC-42 again.
    clearAutonomousWorkDispatchCaches();
    const full = await decide('SVC-42', { inFlightIssues: () => new Set(['LIB-8']) });
    expect(full).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(full.allow === false && full.reason).toContain('Lane A');
  });

  it('the owning book keeps its pause and the label checks still apply first', async () => {
    register([['library', 'LIB'], ['service', 'SVC']]);
    const library = writeBook('library', [item('SVC-42', 1)]);
    writeFile(join(roots.get('library')!, '.pan', 'orders', `${library.id}.json`), JSON.stringify({ ...library, settings: { ...library.settings, posture: 'drain' } }));

    const drained = await decide('SVC-42');
    expect(drained).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(drained.allow === false && drained.reason).toContain('DRAIN');

    clearAutonomousWorkDispatchCaches();
    expect(await decide('SVC-42', { labels: [READY_LABEL, 'parked'] })).toMatchObject({ allow: false, code: 'parked' });
  });

  it('scope and duplicate ownership block pickup', async () => {
    register([['library', 'LIB'], ['service', 'SVC'], ['deploy', 'DEP']]);
    const library = writeBook('library', [item('SVC-42', 1)]);
    const deploy = writeBook('deploy', [item('SVC-42', 1)]);

    const duplicate = await decide('SVC-42');
    expect(duplicate).toMatchObject({ allow: false, code: 'duplicate-book-ownership' });
    expect(duplicate.allow === false && duplicate.reason).toContain(`library/${library.id}`);
    expect(duplicate.allow === false && duplicate.reason).toContain(`deploy/${deploy.id}`);

    // The released label does not let a doubly-owned issue through.
    clearAutonomousWorkDispatchCaches();
    expect(await decide('SVC-42', { labels: [READY_LABEL, RELEASED_LABEL] })).toMatchObject({ allow: false, code: 'duplicate-book-ownership' });

    // Only permitted book owners count: outside the scope, deploy's book neither owns nor duplicates SVC-42.
    clearAutonomousWorkDispatchCaches();
    const scoped = () => [
      { key: 'library', projectRoot: roots.get('library')! },
      { key: 'service', projectRoot: roots.get('service')! },
    ];
    expect(await decide('SVC-42', { owners: scoped })).toMatchObject({
      allow: true,
      startProject: 'service',
      chargedBook: { owner: 'library', bookId: library.id },
    });

    // With the library book outside the scope too, no permitted book releases SVC-42.
    clearAutonomousWorkDispatchCaches();
    const serviceOnly = () => [{ key: 'service', projectRoot: roots.get('service')! }];
    expect(await decide('SVC-42', { owners: serviceOnly })).toMatchObject({ allow: false, code: 'not-released' });

    // An ordinary issue in its own project's book keeps the ordinary decision shape.
    clearAutonomousWorkDispatchCaches();
    writeBook('service', [item('SVC-50', 1)]);
    expect(await decide('SVC-50', { owners: scoped })).toEqual({ allow: true, releaseSource: 'active-order-book' });
  });

  it('shared tracker routes consistently', async () => {
    // Three projects share SVC, and each ticket runs in its own home (PAN-7807).
    register([['service', 'SVC'], ['legacy', 'SVC'], ['deploy', 'SVC']]);
    writeMembers('SVC-42', 'service', []);
    const legacy = writeBook('legacy', [item('SVC-42', 1), item('SVC-43', 2)], 2);
    // SVC-43 is a spanning issue pinned to deploy.
    writeMembers('SVC-43', 'deploy', ['deploy', 'service']);

    const legacyConfig = { key: 'legacy', config: config.projects['legacy']! };
    const sources = createOrderIssueSources(legacyConfig, { resolveProjectFromIssueSync, getProjectSync });
    const prdProject = (issueId: string) => orderWorkProjectOf(issueId, sources, orderHomeRefs(orderPinnedHomes([issueId])))?.key;

    expect(sources.ownerOf('SVC-42')?.key).toBe('legacy');
    expect(prdProject('SVC-42')).toBe('service');
    expect(prdProject('SVC-43')).toBe('deploy');

    for (const issueId of ['SVC-42', 'SVC-43']) {
      clearAutonomousWorkDispatchCaches();
      const decision = await decide(issueId);
      expect(decision).toMatchObject({ allow: true, chargedBook: { owner: 'legacy', bookId: legacy.id } });
      expect(decision.allow && decision.startProject).toBe(prdProject(issueId));
    }
  });

  it('an unreadable home of a spanning issue fails closed', async () => {
    register([['library', 'LIB'], ['service', 'SVC']]);
    writeBook('library', [item('SVC-42', 1)]);
    writeMembers('SVC-42', 'ghost', ['ghost', 'service']);

    const decision = await decide('SVC-42');
    expect(decision).toMatchObject({ allow: false, code: 'home-unresolved' });
    expect(decision.allow === false && decision.reason).toContain('ghost');
  });
});
