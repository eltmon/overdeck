/**
 * PAN-6965: an active order book releases its own project's issues.
 *
 * `activeOrderBookIssues` read `<checkout>/orders`, so it found no book. These
 * tests resolve the default path over real folders, for a project that is its
 * own plan home and for one with a separate plan-home repository, then hold the
 * own-book release to each limit of the autonomous work gate.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READY_LABEL, RELEASED_LABEL } from '../../../../src/lib/backlog/pickup.js';
import type { ProjectConfig, ProjectsConfig } from '../../../../src/lib/projects.js';

const { config } = vi.hoisted(() => ({ config: { projects: {} } as ProjectsConfig }));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    findProjectByPath: (path: string) =>
      Object.values(config.projects).find((project) => resolve(path).startsWith(resolve(project.path))) ?? null,
    getProjectSync: (key: string) => config.projects[key] ?? null,
    listProjectsSync: () => Object.entries(config.projects).map(([key, value]) => ({ key, config: value })),
    resolveProjectFromIssueSync: (issueId: string, labels: string[] = []) =>
      actual.resolveProjectFromIssueSync(issueId, labels, config),
  };
});

import {
  clearAutonomousWorkDispatchCaches,
  decideAutonomousWorkDispatch,
  gatherAutonomousWorkDispatchInput,
  type AutonomousWorkDispatchDeps,
} from '../../../../src/lib/cloister/autonomous-work-dispatch.js';
import { activeOrderBookIndex, activeOrderBookIssues } from '../../../../src/lib/cloister/flywheel.js';
import type { OrderIssueLookup } from '../../../../src/lib/orders/types.js';

const at = '2026-12-20T12:00:00.000Z';
const tempRoots: string[] = [];

type Item = OrderBook['items'][number];
const item = (issue: string, order: number, extra: Partial<Item> = {}): Item =>
  ({ issue, lane: 'A', order, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...extra });

/** Book ids must start with a date. */
function book(name: string, status: OrderBook['status'], items: Item[], settings: Partial<OrderBook['settings']> = {}): OrderBook {
  return { id: `2026-12-20-${name}`, name, status, settings: { laneAConcurrency: 1, posture: 'open', ...settings }, items, createdAt: at, updatedAt: at };
}

/** Register project `svc`; with `planRepo`, its `.pan/` lives in that sub-repository. Returns the project root. */
function registerProject(planRepo?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'pan-6965-'));
  tempRoots.push(root);
  config.projects = {
    svc: {
      name: 'Service',
      path: root,
      issue_prefix: 'SVC',
      ...(planRepo ? { pan_records: { repo: planRepo }, workspace: { repos: [{ name: planRepo, path: planRepo }] } } : {}),
    } as unknown as ProjectConfig,
  };
  return root;
}

function writeBooks(planHome: string, books: OrderBook[]): void {
  const dir = join(planHome, '.pan', 'orders');
  mkdirSync(dir, { recursive: true });
  for (const entry of books) writeFileSync(join(dir, `${entry.id}.json`), JSON.stringify(entry));
  writeFileSync(join(dir, 'index.json'), JSON.stringify(books.map(({ id, name, status }) => ({ id, name, status, updatedAt: at }))));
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

function deps(extra: Partial<AutonomousWorkDispatchDeps> & { labels?: string[] } = {}): AutonomousWorkDispatchDeps {
  const { labels = [READY_LABEL], ...rest } = extra;
  return {
    getIssues: () => ['SVC-1', 'SVC-2', 'SVC-3'].map((identifier) => ({ identifier, labels })),
    findPlannedState: async () => ({ status: 'active', itemCount: 2 }),
    isAutoPickupBacklog: () => false,
    readAutoSpawnConsent: () => false,
    activeBookIssues: (root) => activeOrderBookIssues(root, { issueLookup }),
    activeBookIndex: () => activeOrderBookIndex({ issueLookup }),
    inFlightIssues: () => new Set(),
    pickupConstraint: async () => null,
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
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  config.projects = {};
});

describe('activeOrderBookIssues default path (PAN-6965)', () => {
  it('reads .pan/orders of a project that is its own plan home', async () => {
    const root = registerProject();
    writeBooks(root, [book('b', 'running', [item('SVC-1', 1)])]);
    await expect(activeOrderBookIssues(root, { issueLookup })).resolves.toEqual(new Set(['SVC-1']));
  });

  it('reads .pan/orders of the separate plan-home repository, not of the project root', async () => {
    const root = registerProject('infra');
    writeBooks(join(root, 'infra'), [book('b', 'running', [item('SVC-1', 1)])]);
    writeBooks(root, [book('stray', 'running', [item('SVC-9', 1)])]);
    await expect(activeOrderBookIssues(root, { issueLookup })).resolves.toEqual(new Set(['SVC-1']));
  });

  it('counts only the active book: a draft, queued, archived or finished book releases nothing', async () => {
    const root = registerProject();
    closed = new Set(['SVC-4']);
    writeBooks(root, [
      book('draft', 'draft', [item('SVC-1', 1)]),
      book('archived', 'complete', [item('SVC-2', 1)]),
      book('finished', 'ready', [item('SVC-4', 1)]),
      book('active', 'ready', [item('SVC-3', 1)]),
      book('queued', 'ready', [item('SVC-5', 1)]),
    ]);
    await expect(activeOrderBookIssues(root, { issueLookup })).resolves.toEqual(new Set(['SVC-3']));
  });
});

describe('limits on a start only the own order book releases (PAN-6965)', () => {
  const books = (items: Item[], settings: Partial<OrderBook['settings']> = {}) =>
    writeBooks(registerProject(), [book('b', 'running', items, settings)]);

  it('releases a ready, planned member that no limit holds', async () => {
    books([item('SVC-1', 1)]);
    expect(await decide('SVC-1')).toEqual({ allow: true, releaseSource: 'active-order-book' });
    expect(await decide('SVC-3')).toMatchObject({ allow: false, code: 'not-released' });
  });

  it('starts nothing in a process whose issue service was never started (the deacon child)', async () => {
    books([item('SVC-1', 1)]);
    expect(await decide('SVC-1', { getIssues: undefined })).toMatchObject({ allow: false, code: 'labels-unavailable' });
    // With labels but no started service, lane occupancy is unknown, so the lane counts as full.
    expect(await decide('SVC-1', { inFlightIssues: undefined })).toMatchObject({ allow: false, code: 'book-waiting' });
  });

  it('holds an item whose book prerequisite has not landed', async () => {
    books([item('SVC-1', 1), item('SVC-2', 2, { prereqs: ['SVC-1'] })]);
    const held = await decide('SVC-2');
    expect(held).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(held.allow === false && held.reason).toContain('prerequisite SVC-1');

    closed = new Set(['SVC-1']);
    clearAutonomousWorkDispatchCaches();
    expect(await decide('SVC-2')).toMatchObject({ allow: true });
  });

  it('holds every item of a paused book', async () => {
    books([item('SVC-1', 1)], { posture: 'drain' });
    const held = await decide('SVC-1');
    expect(held).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(held.allow === false && held.reason).toContain('DRAIN');
  });

  it.each(['vetoed', 'parked', 'epic', 'objection'])('holds a member labeled %s', async (label) => {
    books([item('SVC-1', 1)]);
    expect(await decide('SVC-1', { labels: [READY_LABEL, label] })).toMatchObject({ allow: false, code: label });
  });

  it('holds an item while its lane is full', async () => {
    books([item('SVC-1', 1), item('SVC-2', 2)]);
    const held = await decide('SVC-2', { inFlightIssues: () => new Set(['SVC-1']) });
    expect(held).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(held.allow === false && held.reason).toContain('Lane A');
  });

  it('holds an issue a supervised conversation is already working on', async () => {
    books([item('SVC-1', 1)]);
    const held = await decide('SVC-1', { hasActiveConversation: async () => true });
    expect(held).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(held.allow === false && held.reason).toContain('conversation is already working on SVC-1');
  });

  it('applies the pickup hold, and holds when a limit cannot be read', async () => {
    books([item('SVC-1', 1)]);
    const full = await decide('SVC-1', { pickupHold: async () => 'every agent slot is in use (2 of 2)' });
    expect(full).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(full.allow === false && full.reason).toContain('every agent slot is in use');

    const unreadable = await decide('SVC-1', { pickupHold: async () => { throw new Error('disk gone'); } });
    expect(unreadable).toMatchObject({ allow: false, code: 'book-waiting' });
    expect(unreadable.allow === false && unreadable.reason).toContain('disk gone');

    const noIndex = await decide('SVC-1', { activeBookIndex: async () => { throw new Error('no index'); } });
    expect(noIndex).toMatchObject({ allow: false, code: 'book-waiting' });
  });

  it('leaves an operator release alone: the released label needs no book hold', async () => {
    books([item('SVC-1', 1)]);
    expect(await decide('SVC-1', { labels: [READY_LABEL, RELEASED_LABEL], pickupHold: async () => 'full' }))
      .toEqual({ allow: true, releaseSource: 'released-label' });
  });
});
