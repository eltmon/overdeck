/**
 * PAN-6944 orders-home-prd: a spanning issue's PRD is looked up only in the
 * home project pinned by its host membership record (feature workspace draft
 * first, then the home's plan directory), never in the book's own directory or
 * the work project's. A home that cannot be read gives `home-unresolved`, a
 * finding distinct from `missing-prd`. Ordinary issues keep the PAN-6943 search.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrderPayload, getOrdersPayload, postOrderStartPayload, type OrdersRouteDeps } from '../../../../src/dashboard/server/routes/orders.js';
import type { OrderIssueSources, OrderProjectRef } from '../../../../src/lib/orders/issue-sources.js';
import type { OrderBookFinding } from '../../../../src/lib/orders/types.js';
import {
  createOrderPrdLookup,
  orderPinnedHomes,
  validateBookForStart,
} from '../../../../src/lib/orders/validate.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';
import { issueMembersPath } from '../../../../src/lib/workspace-manager/issue-members.js';

const { mockGetProjectSync, planHomeRedirects } = vi.hoisted(() => ({
  mockGetProjectSync: vi.fn(),
  /** Checkout root → plan home, standing in for a configured plan-home repo. */
  planHomeRedirects: new Map<string, string>(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return { ...actual, getProjectSync: mockGetProjectSync };
});

// A project's plan directory is `<plan home>/.pan`; the plan home is the checkout unless redirected.
vi.mock('../../../../src/lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/pan-dir/paths.js')>();
  return {
    ...actual,
    getProjectPanPaths: (projectRoot: string) => {
      const panDir = join(planHomeRedirects.get(projectRoot) ?? projectRoot, '.pan');
      return { panDir, specsDir: join(panDir, 'specs'), draftsDir: join(panDir, 'drafts'), continuesDir: join(panDir, 'continues') };
    },
  };
});

vi.mock('../../../../src/lib/projects/display-name.js', () => ({
  projectNameForKey: async () => null,
  projectNameMap: async () => new Map(),
}));

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
  startSharedIssueService: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
}));

const at = '2026-12-20T12:00:00.000Z';
const ISSUE = 'SVC-42';
const LIBRARY: OrderProjectRef = { key: 'library', name: 'Library' };
const DEPLOY: OrderProjectRef = { key: 'deploy', name: 'Deploy' };

const tempRoots: string[] = [];
let libraryRoot = '';
let serviceRoot = '';
let deployRoot = '';
let projects = new Map<string, ProjectConfig>();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function member(key: string) {
  return { key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'abc123', targetBranch: 'main', state: 'ready' as const };
}

function writeMembers(issue: string, home: string, keys: string[]): void {
  writeFile(issueMembersPath(issue), JSON.stringify({ version: 1, issue, home, members: keys.map(member) }));
}

function item(issue: string, lane: 'A' | 'B', extra: Partial<OrderBook['items'][number]> = {}): OrderBook['items'][number] {
  return { issue, lane, order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...extra };
}

function book(items: OrderBook['items'], id = '2026-12-20-library'): OrderBook {
  return { id, name: 'Library', status: 'ready', settings: { laneAConcurrency: 2, posture: 'open' }, items, createdAt: at, updatedAt: at };
}

/** The library book's `.pan/orders` directory holds `value`. */
function writeBook(value: OrderBook): void {
  const ordersDir = join(libraryRoot, '.pan', 'orders');
  writeFile(join(ordersDir, `${value.id}.json`), JSON.stringify(value));
  writeFile(join(ordersDir, 'index.json'), JSON.stringify([{ id: value.id, name: value.name, status: value.status, updatedAt: value.updatedAt }]));
}

/** The library book; the ordinary (PAN-6943) search would send SVC-42 to deploy's plan directory. */
function sources(): OrderIssueSources {
  return {
    bookProject: LIBRARY,
    bookTracker: () => null,
    ownerOf: () => LIBRARY,
    workProjectOf: (issueId) => (issueId.toUpperCase() === ISSUE ? DEPLOY : LIBRARY),
    workPlanDirOf: (issueId) => (issueId.toUpperCase() === ISSUE ? join(deployRoot, '.pan') : null),
    homeStatusOf: () => ({ kind: 'unclaimed' }),
    trackerOf: () => ({ status: 'connected', tracker: 'github', project: LIBRARY }),
    lookupFailure: () => null,
  };
}

const openIssues = (ids: readonly string[]) => new Map(ids.map((id) => [id.toUpperCase(), { issue: id.toUpperCase(), open: true, parked: false }]));

function routeDeps(extra: Partial<OrdersRouteDeps> = {}): OrdersRouteDeps {
  return {
    stateRoot: () => join(libraryRoot, '.pan'),
    issueLookup: openIssues,
    issueSources: () => sources(),
    startOrderBook: async () => ({ runId: 'RUN-6944' }),
    headroomWarnings: async () => [],
    ...extra,
  };
}

const libraryPan = () => join(libraryRoot, '.pan');
const codes = (findings: readonly OrderBookFinding[]) => findings.map((finding) => finding.code);

beforeEach(() => {
  libraryRoot = tempDir('pan-6944-library-');
  serviceRoot = tempDir('pan-6944-service-');
  deployRoot = tempDir('pan-6944-deploy-');
  projects = new Map([
    ['library', { name: 'Library', path: libraryRoot }],
    ['service', { name: 'Service', path: serviceRoot }],
    ['deploy', { name: 'Deploy', path: deployRoot }],
  ]);
  mockGetProjectSync.mockReset().mockImplementation((key: string) => projects.get(key) ?? null);
  writeMembers(ISSUE, 'service', ['service', 'deploy']);
});

afterEach(() => {
  planHomeRedirects.clear();
  rmSync(issueMembersPath(ISSUE), { force: true });
  rmSync(issueMembersPath('LIB-1'), { force: true });
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe('PAN-6944 orders-home-prd: the PRD of a spanning issue lives in its pinned home', () => {
  it('foreign draft passes list, start and plan', async () => {
    writeFile(join(serviceRoot, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');
    const value = book([item(ISSUE, 'B'), item('LIB-1', 'B', { planAtPickup: true })]);
    writeBook(value);

    // List and detail: the route snapshot builds the pinned homes and passes them to the lookup.
    const list = await getOrdersPayload(routeDeps());
    expect(list.status).toBe(200);
    const listed = (list.body['books'] as Array<Record<string, unknown>>)[0]!;
    expect((listed['itemReadiness'] as Record<string, { hasPrd: boolean }>)[ISSUE]).toEqual({ hasPrd: true });
    const listValidation = listed['validation'] as { blocks: OrderBookFinding[]; warns: OrderBookFinding[] };
    expect(listValidation.blocks).toEqual([]);
    const detail = await getOrderPayload(value.id, routeDeps());
    expect(detail.body['validation']).toEqual(listValidation);

    // Start: validateBookForStart reads the membership record itself.
    const start = await postOrderStartPayload(value.id, routeDeps());
    expect(start.status).toBe(200);
    expect(start.body['runId']).toBe('RUN-6944');

    // Plan: a plan-at-pickup spanning item with its home draft gives no missing-prd warning.
    const planned = validateBookForStart(libraryPan(), book([item(ISSUE, 'B', { planAtPickup: true })]), {
      issueLookup: openIssues,
      issueSources: sources(),
    });
    expect(codes(planned.warns)).not.toContain('missing-prd');
    expect(codes(planned.blocks)).toEqual([]);

    // The work-project warning names the pinned home, not the ordinary work project.
    const foreign = listValidation.warns.find((finding) => finding.code === 'foreign-project' && finding.issue === ISSUE);
    expect(foreign?.message).toContain('Service');
    expect(foreign?.message).not.toContain('Deploy');
  });

  it('the feature workspace draft of the home counts before its primary checkout', () => {
    const workspace = join(serviceRoot, 'workspaces', 'feature-svc-42');
    writeFile(join(workspace, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');

    expect(createOrderPrdLookup(libraryPan(), sources(), orderPinnedHomes([ISSUE]))(ISSUE)).toBe(true);
  });

  it('the workspace draft is read from the workspace plan home, as findDraftPrd resolves it', () => {
    const workspace = join(serviceRoot, 'workspaces', 'feature-svc-42');
    const workspacePlanHome = tempDir('pan-6944-ws-plan-home-');
    planHomeRedirects.set(workspace, workspacePlanHome);
    const lookup = () => createOrderPrdLookup(libraryPan(), sources(), orderPinnedHomes([ISSUE]))(ISSUE);

    // A file in the workspace checkout's own `.pan/` is not the redirected plan home.
    writeFile(join(workspace, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');
    expect(lookup()).toBe(false);

    writeFile(join(workspacePlanHome, '.pan', 'drafts', 'SVC-42.md'), '# PRD\n');
    expect(lookup()).toBe(true);
  });

  it('wrong home or empty draft fails', () => {
    const value = book([item(ISSUE, 'B')]);
    const validate = () => validateBookForStart(libraryPan(), value, { issueLookup: openIssues, issueSources: sources(), books: [] });

    // A matching filename only in the book's own project (library).
    writeFile(join(libraryRoot, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');
    // A matching filename only in a member that is not the home (deploy), which is also the ordinary work project.
    writeFile(join(deployRoot, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');
    let result = validate();
    let missing = result.blocks.filter((finding) => finding.code === 'missing-prd');
    expect(missing.map((finding) => finding.issue)).toEqual([ISSUE]);
    expect(missing[0]!.message).toContain(join(serviceRoot, '.pan'));
    expect(missing[0]!.message).not.toContain(libraryRoot);
    expect(missing[0]!.message).not.toContain(deployRoot);
    expect(createOrderPrdLookup(libraryPan(), sources(), orderPinnedHomes([ISSUE]))(ISSUE)).toBe(false);

    // An empty draft in the home.
    writeFile(join(serviceRoot, '.pan', 'drafts', 'svc-42.md'), '');
    writeFile(join(serviceRoot, 'workspaces', 'feature-svc-42', '.pan', 'drafts', 'svc-42.md'), '');
    result = validate();
    missing = result.blocks.filter((finding) => finding.code === 'missing-prd');
    expect(missing.map((finding) => finding.issue)).toEqual([ISSUE]);
    expect(codes(result.blocks)).not.toContain('home-unresolved');
  });

  it('an inaccessible home gives home-unresolved, distinct from missing-prd, in the snapshot', async () => {
    writeFile(join(libraryRoot, '.pan', 'drafts', 'svc-42.md'), '# PRD\n');
    const value = book([item(ISSUE, 'B')]);
    writeBook(value);
    projects.delete('service');

    const list = await getOrdersPayload(routeDeps());
    const listed = (list.body['books'] as Array<Record<string, unknown>>)[0]!;
    const blocks = (listed['validation'] as { blocks: OrderBookFinding[] }).blocks;
    expect(codes(blocks)).toEqual(['home-unresolved']);
    expect(blocks[0]!.issue).toBe(ISSUE);
    expect(blocks[0]!.message).toContain('service');
    expect((listed['itemReadiness'] as Record<string, { hasPrd: boolean }>)[ISSUE]).toEqual({ hasPrd: false });
    // No work-project warning guesses a project for an issue whose home is unreadable.
    expect(codes((listed['validation'] as { warns: OrderBookFinding[] }).warns)).not.toContain('foreign-project');

    // An injected boolean PRD lookup cannot mask the resolution error as missing-prd.
    const injected = await getOrderPayload(value.id, routeDeps({ hasPrd: () => false }));
    expect(codes((injected.body['validation'] as { blocks: OrderBookFinding[] }).blocks)).toEqual(['home-unresolved']);

    const start = await postOrderStartPayload(value.id, routeDeps());
    expect(start.status).toBe(422);
    expect(codes(start.body['findings'] as OrderBookFinding[])).toEqual(['home-unresolved']);
  });

  it('a corrupt membership record blocks its issue with home-unresolved instead of failing the read', async () => {
    writeFile(issueMembersPath(ISSUE), '{ not json');
    const value = book([item(ISSUE, 'A'), item('LIB-1', 'A')]);
    writeBook(value);

    const list = await getOrdersPayload(routeDeps());
    expect(list.status).toBe(200);
    const blocks = ((list.body['books'] as Array<Record<string, unknown>>)[0]!['validation'] as { blocks: OrderBookFinding[] }).blocks;
    expect(blocks.map((finding) => [finding.code, finding.issue])).toEqual([['home-unresolved', ISSUE]]);
  });

  it('an ordinary issue keeps the book and work-project search', () => {
    // A one-member record is not a spanning issue.
    writeMembers('LIB-1', 'library', ['library']);
    expect(orderPinnedHomes(['LIB-1', 'LIB-2'])).toEqual(new Map());

    const value = book([item('LIB-1', 'B'), item('LIB-2', 'B')]);
    writeFile(join(libraryRoot, '.pan', 'drafts', 'lib-1.md'), '# PRD\n');
    const result = validateBookForStart(libraryPan(), value, { issueLookup: openIssues, issueSources: sources(), books: [] });

    expect(result.blocks).toEqual([{
      code: 'missing-prd',
      issue: 'LIB-2',
      message: `LIB-2 has no draft PRD or canonical spec. Overdeck looked for drafts/lib-2.md and a spec named for LIB-2 in ${libraryPan()} (project Library).`,
    }]);
    expect(validateBookForStart(libraryPan(), value, { issueLookup: openIssues, issueSources: sources(), books: [], pinnedHomes: new Map() }))
      .toEqual(result);
  });
});
