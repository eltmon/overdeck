import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import type { BlockerLanding } from '../../../../lib/orders/blocker-landing.js';
import type { OrderIssueSources } from '../../../../lib/orders/issue-sources.js';
import type { OrderIssueLookup, OrderIssueState } from '../../../../lib/orders/types.js';
import { setStatus } from '../../../../lib/orders/writer.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { createOrderIssueSources } from '../../services/order-issue-sources.js';
import { makeOrdersRouteLayer } from '../orders.js';

const {
  mockGetProjectSync,
  mockFindProjectByPathSync,
  mockListProjectsSync,
  mockListProjectsAsync,
  mockGetProjectPanPaths,
  mockStartFlywheelRun,
  mockBackfillUnknownOrderIssues,
  mockLookUpOrderIssues,
} = vi.hoisted(() => ({
  mockGetProjectSync: vi.fn(),
  mockFindProjectByPathSync: vi.fn(),
  mockListProjectsSync: vi.fn(),
  mockListProjectsAsync: vi.fn(),
  mockGetProjectPanPaths: vi.fn(),
  mockStartFlywheelRun: vi.fn(),
  mockBackfillUnknownOrderIssues: vi.fn(async () => {}),
  mockLookUpOrderIssues: vi.fn(async () => {}),
}));

// PAN-6230 FR-3: display names come from this map, never the real registry.
const projectNames = new Map<string, string>();
vi.mock('../../../../lib/projects/display-name.js', () => ({
  projectNameForKey: async (key: string | null | undefined) => (key ? projectNames.get(key) ?? null : null),
  projectNameMap: async () => projectNames,
}));

vi.mock('../../../../lib/orders/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/orders/resolver.js')>();
  return {
    ...actual,
    backfillUnknownOrderIssues: mockBackfillUnknownOrderIssues,
    lookUpOrderIssues: mockLookUpOrderIssues,
  };
});

// PAN-7627: which tracker an issue belongs to, without the machine's own projects.yaml.
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tracker-utils.js')>();
  return { ...actual, resolveTrackerType: (issueId: string) => (issueId.startsWith('LIN-') ? 'linear' : 'github') };
});

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    getProjectSync: mockGetProjectSync,
    findProjectByPath: mockFindProjectByPathSync,
    listProjectsSync: mockListProjectsSync,
    listProjectsAsync: mockListProjectsAsync,
  };
});

vi.mock('../../../../cli/commands/flywheel.js', () => ({
  startFlywheelRun: mockStartFlywheelRun,
}));

// PAN-3917 FR-2: order books live under the project repo's `.pan/`, resolved by
// getProjectPanPaths — there is no state worktree to read from any more.
vi.mock('../../../../lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/pan-dir/paths.js')>();
  return {
    ...actual,
    getProjectPanPaths: mockGetProjectPanPaths,
  };
});

interface RouteResult {
  status: number;
  body: Record<string, unknown>;
}

/** getProjectPanPaths' shape, with the fixture root standing in for `.pan/`. */
function panPaths(panDir: string) {
  return {
    panDir,
    specsDir: join(panDir, 'specs'),
    draftsDir: join(panDir, 'drafts'),
    continuesDir: join(panDir, 'continues'),
  };
}

const roots: string[] = [];
let defaultPanHome = '';
const at = '2026-07-18T12:00:00.000Z';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * PAN-3917: every fixture plan home lives under the OS temp dir. These used to
 * be created inside `process.cwd()`, so a forked run wrote `.pan/orders/` into
 * the repo root and left it behind.
 */
function gitFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'pan-orders-routes-'));
  const origin = `${root}-origin.git`;
  roots.push(root, origin);
  mkdirSync(root, { recursive: true });
  git(['init'], root);
  git(['config', 'user.name', 'Orders Route Test'], root);
  git(['config', 'user.email', 'orders-routes@example.com'], root);
  writeFileSync(join(root, 'migration-complete.json'), JSON.stringify({ seededAt: at }), 'utf8');
  git(['add', 'migration-complete.json'], root);
  git(['commit', '-m', 'seed'], root);
  // PAN-3917: order books live in the project's own `.pan/`, on its own
  // branch — there is no state branch to seed.
  git(['branch', '-M', 'main'], root);
  execFileSync('git', ['init', '--bare', origin], { encoding: 'utf8' });
  git(['remote', 'add', 'origin', origin], root);
  git(['push', '-u', 'origin', 'main'], root);
  return root;
}

function issueLookup(states: ReadonlyMap<string, OrderIssueState>): OrderIssueLookup {
  return (issueIds) => new Map(
    issueIds
      .map((issue) => issue.toUpperCase())
      .filter((issue) => states.has(issue))
      .map((issue) => [issue, states.get(issue)!]),
  );
}

/** Every issue asked about is open. */
const openIssues: OrderIssueLookup = (issueIds) =>
  new Map(issueIds.map((issue) => [issue.toUpperCase(), { issue: issue.toUpperCase(), open: true, parked: false }]));

async function requestOrdersRoute(
  layer: ReturnType<typeof makeOrdersRouteLayer>,
  path: string,
  init: RequestInit = {},
): Promise<RouteResult> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

function mutation(method: string, body: unknown = {}): RequestInit {
  return {
    method,
    headers: {
      'Content-Type': 'application/json',
      [INTERNAL_TOKEN_HEADER]: 'orders-route-test-token',
    },
    body: JSON.stringify(body),
  };
}

function writeSequence(root: string, issues: readonly string[] = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4']): void {
  mkdirSync(join(root, 'backlog'), { recursive: true });
  const nodes = issues.map((issue, index) => ({
    issue,
    rank: index + 1,
    size: 'S',
    importance: 'medium',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    why: issue,
    gate: 'auto',
    planning: 'auto',
  }));
  writeFileSync(
    join(root, 'backlog', 'sequence.md'),
    `# Backlog\n\n\`\`\`json\n${JSON.stringify({
      version: 1,
      project: 'overdeck',
      generatedAt: at,
      model: 'test',
      pass: 'creation',
      openCount: nodes.length,
      nodes,
      edges: [],
    })}\n\`\`\`\n`,
    'utf8',
  );
}

beforeEach(() => {
  process.env['OVERDECK_INTERNAL_TOKEN'] = 'orders-route-test-token';
  _resetInternalTokenCacheForTests();
  mockGetProjectSync.mockReset().mockReturnValue(null);
  mockFindProjectByPathSync.mockReset().mockReturnValue(null);
  mockListProjectsSync.mockReset().mockReturnValue([]);
  mockListProjectsAsync.mockReset().mockResolvedValue([]);
  // Default to a throwaway plan home so an unconfigured resolution path can
  // never fall through to the repo's own `.pan/`.
  defaultPanHome = mkdtempSync(join(tmpdir(), 'pan-orders-default-'));
  roots.push(defaultPanHome);
  mockGetProjectPanPaths.mockReset().mockReturnValue(panPaths(defaultPanHome));
  mockStartFlywheelRun.mockReset();
  mockBackfillUnknownOrderIssues.mockReset().mockResolvedValue(undefined);
  mockLookUpOrderIssues.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  delete process.env['OVERDECK_INTERNAL_TOKEN'];
  _resetInternalTokenCacheForTests();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('/api/orders routes', () => {
  it('creates, edits, lists, previews, and removes order-book items with progress', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: true }],
      ['PAN-3', { issue: 'PAN-3', open: true, parked: false }],
    ]);
    const layer = makeOrdersRouteLayer({
      stateRoot: () => root,
      issueLookup: issueLookup(states),
      now: () => new Date(at),
      actor: () => 'authenticated-operator',
    });
    const bookId = '2026-07-18-campaign';

    await expect(requestOrdersRoute(layer, '/api/orders', mutation('POST', {
      id: bookId,
      name: 'Campaign',
    }))).resolves.toMatchObject({ status: 200, body: { id: bookId, status: 'draft' } });

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
      actor: 'spoofed-operator',
      items: [
        { issue: 'PAN-1', lane: 'A' },
        { issue: 'PAN-2', lane: 'A', prereqs: ['PAN-1'] },
      ],
    }))).resolves.toMatchObject({ status: 200 });

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}/items/PAN-2`, mutation('PATCH', {
      lane: 'B',
      order: 1,
      prereqs: ['PAN-1', 'pan-3'],
      reVerify: true,
      planAtPickup: true,
    }))).resolves.toMatchObject({
      status: 200,
      body: { items: [
        { issue: 'PAN-1', lane: 'A', addedBy: 'authenticated-operator' },
        { issue: 'PAN-2', lane: 'B', prereqs: ['PAN-1', 'PAN-3'], reVerify: true, planAtPickup: true, addedBy: 'authenticated-operator' },
      ] },
    });

    const detail = await requestOrdersRoute(layer, `/api/orders/${bookId}`);
    expect(detail).toMatchObject({
      status: 200,
      body: {
        id: bookId,
        progress: {
          total: 2,
          landed: 1,
          drained: true,
          items: [
            { issue: 'PAN-1', closed: true, terminal: true },
            { issue: 'PAN-2', parked: true, terminal: true },
          ],
        },
        validation: {
          blocks: [],
          warns: [{ code: 'missing-prd', issue: 'PAN-2' }],
        },
        itemReadiness: { 'PAN-1': { hasPrd: false }, 'PAN-2': { hasPrd: false } },
        prerequisiteTerminal: { 'PAN-1': true, 'PAN-3': false },
      },
    });

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}`, mutation('PATCH', {
      settings: { posture: 'drain', postureSetAt: 'spoofed', postureSetBy: 'spoofed' },
    }))).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining('server-controlled') } });

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}`, mutation('PATCH', {
      name: 'Renamed campaign',
      settings: { laneAConcurrency: 3, posture: 'drain', postureReason: 'Operator hold' },
      status: 'ready',
    }))).resolves.toMatchObject({
      status: 200,
      body: {
        name: 'Renamed campaign',
        status: 'ready',
        settings: {
          laneAConcurrency: 3,
          posture: 'drain',
          postureSetAt: at,
          postureSetBy: 'authenticated-operator',
        },
      },
    });

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}`, mutation('PATCH', {
      status: 'running',
      runId: 'RUN-SPOOFED',
    }))).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining('may only transition') } });

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
      status: 200,
      body: { books: [{ id: bookId, name: 'Renamed campaign' }] },
    });

    const preview = await requestOrdersRoute(layer, `/api/orders/${bookId}/preview-brief`);
    expect(preview.status).toBe(200);
    expect(preview.body['brief']).toContain('B1 PAN-2 — after PAN-1, PAN-3; re-verify PRD; plan at pickup');

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}/items/PAN-1`, mutation('DELETE')))
      .resolves.toMatchObject({ status: 200, body: { items: [{ issue: 'PAN-2', order: 1 }] } });
  });

  it('enriches the book list from one issue-state snapshot', async () => {
    const root = gitFixture();
    const lookup = vi.fn(() => new Map([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]));
    const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: lookup, hasPrd: () => true });
    for (const [id, issue] of [['2026-07-18-one', 'PAN-1'], ['2026-07-18-two', 'PAN-2']] as const) {
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: id }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue, lane: 'A' }] }));
    }
    lookup.mockClear();

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
      status: 200,
      body: { books: [{ id: '2026-07-18-one' }, { id: '2026-07-18-two' }] },
    });
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledWith(['PAN-1', 'PAN-2']);
  });

  it('returns phase active for the first ready book and queued with queuePosition 2 for the next', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
      ['PAN-3', { issue: 'PAN-3', open: false, parked: false }],
      ['PAN-4', { issue: 'PAN-4', open: false, parked: false }],
    ]);
    const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true });
    const books = [
      ['2026-07-18-first', 'PAN-1', 'ready'],
      ['2026-07-18-second', 'PAN-2', 'ready'],
      ['2026-07-18-draft', 'PAN-3', 'draft'],
      ['2026-07-18-archived', 'PAN-4', 'complete'],
    ] as const;
    for (const [id, issue, status] of books) {
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: id }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue, lane: 'A' }] }));
      if (status !== 'draft') await setStatus(root, id, status);
    }

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
      status: 200,
      body: { books: [
        { id: '2026-07-18-first', phase: 'active', queuePosition: 1, finished: false },
        { id: '2026-07-18-second', phase: 'queued', queuePosition: 2, finished: false },
        { id: '2026-07-18-draft', phase: 'draft', queuePosition: null, finished: true },
        { id: '2026-07-18-archived', phase: 'archived', queuePosition: null, finished: true },
      ] },
    });
    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-second')).resolves.toMatchObject({
      status: 200,
      body: { id: '2026-07-18-second', phase: 'queued', queuePosition: 2, finished: false },
    });
  });

  it('skips a finished first ready book: it is queued, finished and unnumbered, and the next ready book is active', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);
    const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true });
    for (const [id, issue] of [['2026-07-18-first', 'PAN-1'], ['2026-07-18-second', 'PAN-2']] as const) {
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: id }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue, lane: 'A' }] }));
      await setStatus(root, id, 'ready');
    }

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
      status: 200,
      body: { books: [
        { id: '2026-07-18-first', phase: 'queued', queuePosition: null, finished: true },
        { id: '2026-07-18-second', phase: 'active', queuePosition: 1, finished: false },
      ] },
    });
  });

  it('awaits an injected backfillIssues with every book in index order before the response', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);
    const backfillIssues = vi.fn(async () => {});
    const layer = makeOrdersRouteLayer({
      stateRoot: () => root,
      issueLookup: issueLookup(states),
      hasPrd: () => true,
      backfillIssues,
    });
    for (const [id, issue] of [['2026-07-18-first', 'PAN-1'], ['2026-07-18-second', 'PAN-2']] as const) {
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: id }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue, lane: 'A' }] }));
    }
    backfillIssues.mockClear();

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({ status: 200 });

    expect(backfillIssues).toHaveBeenCalledOnce();
    expect(backfillIssues.mock.calls[0]![0]).toMatchObject([
      { id: '2026-07-18-first' },
      { id: '2026-07-18-second' },
    ]);
    expect(mockBackfillUnknownOrderIssues).not.toHaveBeenCalled();
  });

  it('reads prerequisiteTerminal true for a merged external prerequisite (PAN-7353)', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);
    let landing: BlockerLanding | null = { state: 'landed' };
    const blockerLandings = async () => new Map(landing ? [['PAN-1', landing]] : []);
    const layer = makeOrdersRouteLayer({
      stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true, spanning: { blockerLandings },
    });
    const bookId = '2026-07-18-merged';
    await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'Merged' }));
    await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
      items: [{ issue: 'PAN-2', lane: 'A', prereqs: ['PAN-1'] }],
    }));

    await expect(requestOrdersRoute(layer, `/api/orders/${bookId}`)).resolves.toMatchObject({
      status: 200,
      body: { prerequisiteTerminal: { 'PAN-1': true }, prerequisiteLandings: { 'PAN-1': { state: 'landed' } } },
    });

    // PAN-8314: the landing says how far a prerequisite is that does not release yet, in the list too.
    landing = { state: 'main-red' };
    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
      body: { books: [{ prerequisiteTerminal: { 'PAN-1': false }, prerequisiteLandings: { 'PAN-1': { state: 'main-red' } } }] },
    });
    landing = null;
    const { body } = await requestOrdersRoute(layer, `/api/orders/${bookId}`);
    expect(body['prerequisiteTerminal']).toEqual({ 'PAN-1': false });
    expect(body).not.toHaveProperty('prerequisiteLandings');
  });

  it('attempts no live backfill when a test injects issueLookup without backfillIssues', async () => {
    const root = gitFixture();
    const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: () => new Map(), hasPrd: () => true });

    await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({ status: 200 });

    expect(mockBackfillUnknownOrderIssues).not.toHaveBeenCalled();
  });

  describe('status transitions', () => {
    const openStates = new Map<string, OrderIssueState>([
      ['PAN-1', { issue: 'PAN-1', open: true, parked: false }],
      ['PAN-2', { issue: 'PAN-2', open: true, parked: false }],
    ]);

    async function bookWith(layer: ReturnType<typeof makeOrdersRouteLayer>, id: string, issue: string, queue = true) {
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: id }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue, lane: 'A' }] }));
      if (queue) await requestOrdersRoute(layer, `/api/orders/${id}`, mutation('PATCH', { status: 'ready' }));
    }

    it('moves a ready book back to draft', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(openStates), hasPrd: () => true });
      await bookWith(layer, '2026-07-18-first', 'PAN-1');

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'draft' })))
        .resolves.toMatchObject({ status: 200, body: { status: 'draft', phase: 'draft', queuePosition: null } });
    });

    it('archives a ready book and frees the active slot for the next ready book', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(openStates), hasPrd: () => true });
      await bookWith(layer, '2026-07-18-first', 'PAN-1');
      await bookWith(layer, '2026-07-18-second', 'PAN-2');

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'complete' })))
        .resolves.toMatchObject({ status: 200, body: { status: 'complete', phase: 'archived' } });
      await expect(requestOrdersRoute(layer, '/api/orders')).resolves.toMatchObject({
        status: 200,
        body: { books: [
          { id: '2026-07-18-first', phase: 'archived' },
          { id: '2026-07-18-second', phase: 'active', queuePosition: 1 },
        ] },
      });
    });

    it('restores an archived book as a draft', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(openStates), hasPrd: () => true });
      await bookWith(layer, '2026-07-18-first', 'PAN-1');
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'complete' }));

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'draft' })))
        .resolves.toMatchObject({ status: 200, body: { status: 'draft', phase: 'draft' } });
    });

    it('refuses to restore an archived book whose issue now belongs to another book with a 409', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(openStates), hasPrd: () => true });
      await bookWith(layer, '2026-07-18-old', 'PAN-1');
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-old', mutation('PATCH', { status: 'complete' }));
      await bookWith(layer, '2026-07-18-new', 'PAN-1');

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-old', mutation('PATCH', { status: 'draft' })))
        .resolves.toEqual({
          status: 409,
          body: { error: 'Order book 2026-07-18-old cannot be restored: PAN-1 already belongs to order book 2026-07-18-new' },
        });
      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-old'))
        .resolves.toMatchObject({ status: 200, body: { status: 'complete' } });
    });

    it('refuses complete to ready with a 400', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(openStates), hasPrd: () => true });
      await bookWith(layer, '2026-07-18-first', 'PAN-1');
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'complete' }));

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'ready' })))
        .resolves.toEqual({
          status: 400,
          body: { error: 'Order book 2026-07-18-first must be draft before it can be queued' },
        });
      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first', mutation('PATCH', { status: 'running' })))
        .resolves.toEqual({
          status: 400,
          body: { error: 'status may only transition to ready, draft, or complete through this route' },
        });
      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-first'))
        .resolves.toMatchObject({ status: 200, body: { status: 'complete' } });
    });

    it('starts a ready book whose landed issues are closed', async () => {
      const root = gitFixture();
      const states = new Map<string, OrderIssueState>([
        ['PAN-1', { issue: 'PAN-1', open: false, parked: false }],
        ['PAN-2', { issue: 'PAN-2', open: false, parked: false }],
      ]);
      const startOrderBook = vi.fn(async () => ({ runId: 'RUN-7' }));
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true, startOrderBook });
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: '2026-07-18-landed', name: 'Landed' }));
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-landed/items', mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }, { issue: 'PAN-2', lane: 'A' }],
      }));
      await setStatus(root, '2026-07-18-landed', 'ready');

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-landed/start', mutation('POST')))
        .resolves.toEqual({ status: 200, body: { ok: true, runId: 'RUN-7', warnings: [] } });
      expect(startOrderBook).toHaveBeenCalledOnce();
    });

    // PAN-6057 preflight-orders.ac1
    it('starts the book and returns a headroom line among its warnings', async () => {
      const root = gitFixture();
      const states = new Map<string, OrderIssueState>([['PAN-1', { issue: 'PAN-1', open: false, parked: false }]]);
      const startOrderBook = vi.fn(async () => ({ runId: 'RUN-H' }));
      const line = 'Headroom: Claude weekly limit at 84% (resets Sat 4:00 PM). The run starts anyway.';
      const layer = makeOrdersRouteLayer({
        stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true, startOrderBook,
        headroomWarnings: async () => [line],
      });
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: '2026-07-18-headroom', name: 'Headroom' }));
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-headroom/items', mutation('POST', { items: [{ issue: 'PAN-1', lane: 'A' }] }));
      await setStatus(root, '2026-07-18-headroom', 'ready');

      await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-headroom/start', mutation('POST')))
        .resolves.toEqual({ status: 200, body: { ok: true, runId: 'RUN-H', warnings: [{ code: 'headroom', issue: '', message: line }] } });
      expect(startOrderBook).toHaveBeenCalledOnce();
    });
  });

  it('returns sequenced backlog candidates excluding every active-book member', async () => {
    const root = gitFixture();
    const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: openIssues });
    const bookId = '2026-07-18-filter';
    await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'Filter' }));
    await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
      items: [{ issue: 'PAN-2', lane: 'A' }],
    }));
    writeSequence(root);

    await expect(requestOrdersRoute(layer, '/api/orders/backlog-candidates?limit=2')).resolves.toEqual({
      status: 200,
      body: {
        candidates: [
          expect.objectContaining({ issue: 'PAN-1', rank: 1, position: 1 }),
          expect.objectContaining({ issue: 'PAN-3', rank: 3, position: 2 }),
        ],
      },
    });
  });

  it.each([
    ['all', ['PAN-1', 'PAN-2', 'PAN-3'], { landed: 3, remaining: 0, sentence: 'All 3 landed. Nothing left to start.' }],
    ['some', ['PAN-1'], { landed: 2, remaining: 1, sentence: '1 of 3 still to do.' }],
    ['none', [], { landed: 0, remaining: 3, sentence: '3 of 3 still to do.' }],
  ])('show-same-words.ac1: says what is left of a draft with %s of its issues done', async (name, closed, expected) => {
    const root = gitFixture();
    const layer = makeOrdersRouteLayer({
      stateRoot: () => root,
      hasPrd: () => true,
      issueLookup: (ids) => new Map(ids.map((id) => [id, { issue: id, open: !closed.includes(id), parked: false }])),
      // PAN-2 is merged and still open in the tracker, which counts as landed.
      issueStates: () => new Map(name === 'some' ? [['PAN-2', { issueId: 'PAN-2', state: 'merged' as const }]] : []),
    });
    const id = '2026-07-18-work';
    await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: 'Work' }));
    await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: ['PAN-1', 'PAN-2', 'PAN-3'].map((issue) => ({ issue, lane: 'A' })) }));

    const work = { total: 3, parked: 0, abandoned: 0, ...expected };
    expect((await requestOrdersRoute(layer, `/api/orders/${id}`)).body['work']).toEqual(work);
    expect((await requestOrdersRoute(layer, '/api/orders')).body).toMatchObject({ books: [{ work }] });
  });

  describe('suggestions hold only what can start (PAN-7627)', () => {
    const backlog = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-6', 'LIN-7', 'PAN-8', 'PAN-9'];
    const open = (issue: string, facts: Partial<OrderIssueState> = {}): [string, OrderIssueState] =>
      [issue, { issue, open: true, parked: false, ...facts }];

    /** PAN-1 closed, PAN-2 merged, PAN-3 parked, PAN-4 running, PAN-5 without a row; the rest can start. */
    function filteringLayer(root: string) {
      return makeOrdersRouteLayer({
        stateRoot: () => root,
        issueLookup: issueLookup(new Map([
          open('PAN-1', { open: false }), open('PAN-2'), open('PAN-3', { parked: true }), open('PAN-4'),
          open('PAN-6'), open('PAN-8'), open('PAN-9'),
        ])),
        issueStates: () => new Map([
          ['PAN-2', { issueId: 'PAN-2', state: 'merged' }],
          ['PAN-4', { issueId: 'PAN-4', state: 'working' }],
        ]),
      });
    }

    it('leaves out closed, merged, parked, running and unknown GitHub issues before it applies the limit', async () => {
      const root = gitFixture();
      writeSequence(root, backlog);
      const { status, body } = await requestOrdersRoute(filteringLayer(root), '/api/orders/backlog-candidates?limit=3');
      expect(status).toBe(200);
      expect((body['candidates'] as Array<Record<string, unknown>>).map(({ issue, rank, position }) => ({ issue, rank, position }))).toEqual([
        { issue: 'PAN-6', rank: 6, position: 1 },
        { issue: 'LIN-7', rank: 7, position: 2 },
        { issue: 'PAN-8', rank: 8, position: 3 },
      ]);
    });

    it('says that it is loading while the issue store has not started', async () => {
      const root = gitFixture();
      writeSequence(root);
      const layer = makeOrdersRouteLayer({ stateRoot: () => root });
      await expect(requestOrdersRoute(layer, '/api/orders/backlog-candidates')).resolves.toEqual({
        status: 200, body: { candidates: [], loading: true },
      });
    });

    it('open-suggestions.ac5: reading the books, one book and the suggestions leaves the order files as they are', async () => {
      const root = gitFixture();
      const layer = filteringLayer(root);
      const id = '2026-07-18-unchanged';
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id, name: 'Unchanged' }));
      await requestOrdersRoute(layer, `/api/orders/${id}/items`, mutation('POST', { items: [{ issue: 'PAN-1', lane: 'A' }, { issue: 'PAN-6', lane: 'A' }] }));
      writeSequence(root, backlog);
      const files = () => readdirSync(join(root, 'orders'), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [path, readFileSync(path, 'utf8')]);
      const before = files();
      expect(before.length).toBeGreaterThan(1);

      for (const path of ['/api/orders', `/api/orders/${id}`, '/api/orders/backlog-candidates']) {
        await expect(requestOrdersRoute(layer, path)).resolves.toMatchObject({ status: 200 });
      }

      expect(files()).toEqual(before);
    });
  });

  it('returns validation findings without starting, then delegates a clean book to the shared start path', async () => {
    const root = gitFixture();
    const states = new Map<string, OrderIssueState>([
      ['PAN-10', { issue: 'PAN-10', open: true, parked: false }],
    ]);
    const startOrderBook = vi.fn(async () => ({ runId: 'RUN-88' }));
    const layer = makeOrdersRouteLayer({
      stateRoot: () => root,
      issueLookup: issueLookup(states),
      startOrderBook,
    });

    await requestOrdersRoute(layer, '/api/orders', mutation('POST', {
      id: '2026-07-18-blocked',
      name: 'Blocked',
    }));
    await requestOrdersRoute(layer, '/api/orders/2026-07-18-blocked/items', mutation('POST', {
      items: [{ issue: 'PAN-9', lane: 'A' }],
    }));

    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-blocked/start', mutation('POST')))
      .resolves.toMatchObject({
        status: 422,
        body: {
          error: 'Order book 2026-07-18-blocked cannot start',
          findings: [{ code: 'issue-not-open', issue: 'PAN-9' }],
        },
      });
    expect(startOrderBook).not.toHaveBeenCalled();

    await requestOrdersRoute(layer, '/api/orders', mutation('POST', {
      id: '2026-07-18-clean',
      name: 'Clean',
    }));
    await requestOrdersRoute(layer, '/api/orders/2026-07-18-clean/items', mutation('POST', {
      items: [{ issue: 'PAN-10', lane: 'A' }],
    }));

    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-clean/start', mutation('POST')))
      .resolves.toEqual({ status: 200, body: { ok: true, runId: 'RUN-88', warnings: [] } });
    expect(startOrderBook).toHaveBeenCalledOnce();
    expect(startOrderBook).toHaveBeenCalledWith(expect.objectContaining({ id: '2026-07-18-clean' }));
  });

  it('resolves ?project=<key> through the projects registry and stamps the envelope', async () => {
    const rootA = gitFixture();
    const rootB = gitFixture();
    const projectA = { path: '/fake/project-a' } as ProjectConfig;
    const projectB = { path: '/fake/project-b' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => {
      if (key === 'project-a') return projectA;
      if (key === 'project-b') return projectB;
      return null;
    });
    mockGetProjectPanPaths.mockImplementation((projectRoot: string) => panPaths(
      projectRoot === projectA.path ? rootA : rootB,
    ));

    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });
    await expect(requestOrdersRoute(layer, '/api/orders?project=project-a', mutation('POST', {
      id: '2026-07-18-book-a',
      name: 'Book A',
    }))).resolves.toMatchObject({ status: 200, body: { id: '2026-07-18-book-a' } });
    await expect(requestOrdersRoute(layer, '/api/orders?project=project-b', mutation('POST', {
      id: '2026-07-18-book-b',
      name: 'Book B',
    }))).resolves.toMatchObject({ status: 200, body: { id: '2026-07-18-book-b' } });

    await expect(requestOrdersRoute(layer, '/api/orders?project=project-a')).resolves.toMatchObject({
      status: 200,
      body: { project: 'project-a', books: [{ id: '2026-07-18-book-a' }] },
    });
    await expect(requestOrdersRoute(layer, '/api/orders?project=project-b')).resolves.toMatchObject({
      status: 200,
      body: { project: 'project-b', books: [{ id: '2026-07-18-book-b' }] },
    });
  });

  it('PAN-6230 FR-3: names the project beside its registration key on the envelope and every book', async () => {
    const root = gitFixture();
    const project = { name: 'overdeck', path: '/fake/od-registry' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'od-registry' || key === 'unnamed-key' ? project : null));
    mockGetProjectPanPaths.mockImplementation(() => panPaths(root));
    projectNames.clear();
    projectNames.set('od-registry', 'overdeck');

    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });
    await expect(requestOrdersRoute(layer, '/api/orders?project=od-registry', mutation('POST', {
      id: '2026-07-18-named',
      name: 'Named book',
    }))).resolves.toMatchObject({ status: 200, body: { id: '2026-07-18-named', project: 'od-registry', projectName: 'overdeck' } });

    await expect(requestOrdersRoute(layer, '/api/orders?project=od-registry')).resolves.toMatchObject({
      status: 200,
      body: { project: 'od-registry', projectName: 'overdeck', books: [{ id: '2026-07-18-named', project: 'od-registry', projectName: 'overdeck' }] },
    });
    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-named?project=od-registry')).resolves.toMatchObject({
      status: 200,
      body: { id: '2026-07-18-named', project: 'od-registry', projectName: 'overdeck' },
    });

    // A key with no registered display name keeps its project and gets projectName null.
    await expect(requestOrdersRoute(layer, '/api/orders?project=unnamed-key')).resolves.toMatchObject({
      status: 200,
      body: { project: 'unnamed-key', projectName: null, books: [{ project: 'unnamed-key', projectName: null }] },
    });
    projectNames.clear();
  });

  it('answers all=1 for all projects and hides items from a restricted caller', async () => {
    const configs = ['gotu', 'krux'].map((key) => ({ name: key.toUpperCase(), path: gitFixture() }) as ProjectConfig);
    const [gotu, krux] = configs as [ProjectConfig, ProjectConfig];
    mockGetProjectSync.mockImplementation((key: string) => ({ gotu, krux })[key] ?? null);
    mockGetProjectPanPaths.mockImplementation((path: string) => panPaths(path));
    mockListProjectsAsync.mockResolvedValue([{ key: 'gotu', config: gotu }, { key: 'krux', config: krux }]);
    const setup = makeOrdersRouteLayer({ issueLookup: openIssues });
    for (const key of ['gotu', 'krux']) {
      const id = `2026-07-18-${key}`;
      await requestOrdersRoute(setup, `/api/orders?project=${key}`, mutation('POST', { id, name: key }));
      await requestOrdersRoute(setup, `/api/orders/${id}/items?project=${key}`, mutation('POST', { items: [{ issue: `${key}-1`, lane: 'A' }] }));
    }

    const open = await requestOrdersRoute(makeOrdersRouteLayer({ readScope: () => null }), '/api/orders?all=1');
    const restricted = makeOrdersRouteLayer({ readScope: () => ({ readable: new Set() }) });
    const hidden = await requestOrdersRoute(restricted, '/api/orders?all=1');
    const single = await requestOrdersRoute(restricted, '/api/orders?project=krux');

    expect(open).toMatchObject({ status: 200, body: { reading: 0, failed: [], books: [
      { project: 'gotu', projectName: 'GOTU', items: [{ issue: 'GOTU-1', lane: 'A', addedBy: expect.any(String) }] },
      { project: 'krux', projectName: 'KRUX', items: [{ issue: 'KRUX-1', lane: 'A' }] },
    ] } });
    const rows = hidden.body['books'] as Array<Record<string, unknown>>;
    expect(rows.map((row) => row['items'])).toEqual([
      [{ issue: 'GOTU-1', status: 'open', waitingReason: 'The order book is not queued yet' }],
      [{ issue: 'KRUX-1', status: 'open', waitingReason: 'The order book is not queued yet' }],
    ]);
    expect(rows[1]!['items']).toEqual((single.body['books'] as Array<Record<string, unknown>>)[0]!['items']);
    expect(rows[1]!['progress']).toMatchObject({ items: [] });
  });

  it('rejects an unknown ?project= key with 400 across GET and mutation routes', async () => {
    mockGetProjectSync.mockReturnValue(null);
    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });

    await expect(requestOrdersRoute(layer, '/api/orders?project=ghost-project')).resolves.toMatchObject({
      status: 400,
      body: { error: expect.stringContaining('Unknown project: ghost-project') },
    });
    await expect(requestOrdersRoute(layer, '/api/orders?project=ghost-project', mutation('POST', {
      name: 'Should not be created',
    }))).resolves.toMatchObject({
      status: 400,
      body: { error: expect.stringContaining('Unknown project: ghost-project') },
    });
  });

  it('scans other registered projects when the book is missing from the default state root', async () => {
    const defaultRoot = gitFixture();
    const otherRoot = gitFixture();
    const defaultProject = { path: '/fake/default-project' } as ProjectConfig;
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;

    mockFindProjectByPathSync.mockReturnValue(defaultProject);
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockListProjectsSync.mockReturnValue([
      { key: 'default-project', config: defaultProject },
      { key: 'other-project', config: otherProject },
    ]);
    mockGetProjectPanPaths.mockImplementation((projectRoot: string) => panPaths(
      projectRoot === defaultProject.path ? defaultRoot : otherRoot,
    ));

    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });
    await requestOrdersRoute(layer, '/api/orders?project=other-project', mutation('POST', {
      id: '2026-07-18-scanned',
      name: 'Scanned book',
    }));

    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-scanned')).resolves.toMatchObject({
      status: 200,
      body: { id: '2026-07-18-scanned', project: 'other-project', phase: 'draft', queuePosition: null },
    });
  });

  it('returns the same 404 when the book exists in no registered project', async () => {
    const defaultRoot = gitFixture();
    const otherRoot = gitFixture();
    const defaultProject = { path: '/fake/default-project' } as ProjectConfig;
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;

    mockFindProjectByPathSync.mockReturnValue(defaultProject);
    mockListProjectsSync.mockReturnValue([
      { key: 'default-project', config: defaultProject },
      { key: 'other-project', config: otherProject },
    ]);
    mockGetProjectPanPaths.mockImplementation((projectRoot: string) => panPaths(
      projectRoot === defaultProject.path ? defaultRoot : otherRoot,
    ));

    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });
    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-nowhere')).resolves.toMatchObject({
      status: 404,
      body: { error: 'Order book not found: 2026-07-18-nowhere' },
    });
  });

  it('does not scan when ?project= is explicit — a missing book in that project 404s', async () => {
    const otherRoot = gitFixture();
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockGetProjectPanPaths.mockReturnValue(panPaths(otherRoot));
    mockListProjectsSync.mockReturnValue([{ key: 'other-project', config: otherProject }]);

    const layer = makeOrdersRouteLayer({ issueLookup: () => new Map() });
    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-nowhere?project=other-project'))
      .resolves.toMatchObject({ status: 404, body: { error: 'Order book not found: 2026-07-18-nowhere' } });
    expect(mockListProjectsSync).not.toHaveBeenCalled();
  });

  it('starts the Flywheel with cwd set to the non-default project\'s resolved path', async () => {
    const otherRoot = gitFixture();
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockGetProjectPanPaths.mockReturnValue(panPaths(otherRoot));
    mockStartFlywheelRun.mockResolvedValue({ runId: 'RUN-OTHER' });

    const states = new Map<string, OrderIssueState>([['PAN-20', { issue: 'PAN-20', open: true, parked: false }]]);
    const layer = makeOrdersRouteLayer({ issueLookup: issueLookup(states) });
    await requestOrdersRoute(layer, '/api/orders?project=other-project', mutation('POST', {
      id: '2026-07-18-cross-start',
      name: 'Cross start',
    }));
    await requestOrdersRoute(layer, '/api/orders/2026-07-18-cross-start/items?project=other-project', mutation('POST', {
      items: [{ issue: 'PAN-20', lane: 'A' }],
    }));

    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-cross-start/start?project=other-project', mutation('POST')))
      .resolves.toEqual({ status: 200, body: { ok: true, runId: 'RUN-OTHER', warnings: [] } });
    expect(mockStartFlywheelRun).toHaveBeenCalledWith({ cwd: '/fake/other-project', orders: '2026-07-18-cross-start', projectPath: '/fake/other-project' });
  });

  it('keeps starting from the default project root when the book lives there', async () => {
    const defaultRoot = gitFixture();
    const defaultProject = { path: defaultPanHome } as ProjectConfig;
    mockFindProjectByPathSync.mockReturnValue(defaultProject);
    mockListProjectsSync.mockReturnValue([{ key: 'default-project', config: defaultProject }]);
    mockGetProjectPanPaths.mockReturnValue(panPaths(defaultRoot));
    mockStartFlywheelRun.mockResolvedValue({ runId: 'RUN-DEFAULT' });

    const states = new Map<string, OrderIssueState>([['PAN-21', { issue: 'PAN-21', open: true, parked: false }]]);
    const layer = makeOrdersRouteLayer({ issueLookup: issueLookup(states) });
    await requestOrdersRoute(layer, '/api/orders', mutation('POST', {
      id: '2026-07-18-default-start',
      name: 'Default start',
    }));
    await requestOrdersRoute(layer, '/api/orders/2026-07-18-default-start/items', mutation('POST', {
      items: [{ issue: 'PAN-21', lane: 'A' }],
    }));

    await expect(requestOrdersRoute(layer, '/api/orders/2026-07-18-default-start/start', mutation('POST')))
      .resolves.toEqual({ status: 200, body: { ok: true, runId: 'RUN-DEFAULT', warnings: [] } });
    expect(mockStartFlywheelRun).toHaveBeenCalledWith({ cwd: defaultPanHome, orders: '2026-07-18-default-start', projectPath: defaultPanHome });
  });

  describe('PAN-6923: the tracker problem behind an unresolved issue', () => {
    function fakeSources(overrides: Partial<OrderIssueSources>): OrderIssueSources {
      return {
        bookProject: { key: 'gotu', name: 'Gotu' },
        bookTracker: () => null,
        ownerOf: () => ({ key: 'gotu', name: 'Gotu' }),
        workProjectOf: () => ({ key: 'gotu', name: 'Gotu' }),
        workPlanDirOf: () => null,
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: { key: 'gotu', name: 'Gotu' } }),
        lookupFailure: () => null,
        ...overrides,
      };
    }

    it('server-sources.ac5 (route level): the add route, the single-book route and the list route build issueSources exactly once per request', async () => {
      const root = gitFixture();
      const gotu = { name: 'Gotu', path: root } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(root));

      // No issueLookup here on purpose: with it injected, backfillFor and
      // lookUpAddedIssues already skip building sources of their own, which
      // would hide the double build this test exists to catch.
      const sources = fakeSources({});
      const issueSources = vi.fn(() => sources);
      const layer = makeOrdersRouteLayer({ issueSources });
      const bookId = '2026-07-18-sources-once';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'Sources once' }));

      issueSources.mockClear();
      await requestOrdersRoute(layer, `/api/orders/${bookId}/items?project=gotu`, mutation('POST', {
        items: [{ issue: 'GOTU-1', lane: 'A' }, { issue: 'GOTU-2', lane: 'A' }],
      }));
      expect(issueSources).toHaveBeenCalledTimes(1);

      issueSources.mockClear();
      await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);
      expect(issueSources).toHaveBeenCalledTimes(1);

      // An empty book in the list: the list route builds one sources object
      // for the whole request, not one per book it enriches.
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: '2026-07-18-sources-once-empty-a', name: 'A' }));
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: '2026-07-18-sources-once-empty-b', name: 'B' }));
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: '2026-07-18-sources-once-empty-c', name: 'C' }));
      issueSources.mockClear();
      await requestOrdersRoute(layer, '/api/orders?project=gotu');
      expect(issueSources).toHaveBeenCalledTimes(1);
    });

    it('FR-3: the list route and the single-book route give one book the same validation', async () => {
      const root = gitFixture();
      const gotu = { name: 'Gotu', path: root } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(root));

      const sources = fakeSources({
        trackerOf: () => ({ status: 'no-credentials', tracker: 'linear', project: { key: 'gotu', name: 'Gotu' } }),
      });
      const layer = makeOrdersRouteLayer({ issueLookup: () => new Map(), issueSources: () => sources });
      const bookId = '2026-07-18-fr3';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'FR3' }));
      await requestOrdersRoute(layer, `/api/orders/${bookId}/items?project=gotu`, mutation('POST', {
        items: [{ issue: 'GOTU-1', lane: 'A' }],
      }));

      const list = await requestOrdersRoute(layer, '/api/orders?project=gotu');
      const single = await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);
      const listBook = (list.body['books'] as Array<Record<string, unknown>>).find((candidate) => candidate['id'] === bookId);

      expect(listBook?.['validation']).toEqual(single.body['validation']);
      expect(listBook?.['validation']).toMatchObject({
        blocks: [expect.objectContaining({ code: 'tracker-not-connected' })],
      });
    });

    it('POST /api/orders for a project with no usable tracker gives M-9 and empty-book, never pan up', async () => {
      const root = gitFixture();
      const gotu = { name: 'Gotu', path: root } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(root));

      const sources = fakeSources({
        bookTracker: () => ({ status: 'no-tracker', project: { key: 'gotu', name: 'Gotu' } }),
      });
      const layer = makeOrdersRouteLayer({ issueLookup: () => new Map(), issueSources: () => sources });

      const result = await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', {
        id: '2026-07-18-m9',
        name: 'M9',
      }));

      expect(result.status).toBe(200);
      const validation = result.body['validation'] as { blocks: Array<{ code: string; message: string }> };
      expect(validation.blocks.map((finding) => finding.code)).toEqual(['tracker-not-connected', 'empty-book']);
      expect(validation.blocks[0]!.message).toContain('has no usable tracker');
      expect(JSON.stringify(validation)).not.toContain('pan up');
    });

    it('add-warnings.ac1: adding two issues no connected tracker knows stores both and warns once', async () => {
      const root = gitFixture();
      const gotu = { name: 'Gotu', path: root } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(root));

      const sources = fakeSources({
        trackerOf: () => ({ status: 'no-credentials', tracker: 'linear', project: { key: 'gotu', name: 'Gotu' } }),
      });
      const layer = makeOrdersRouteLayer({ issueLookup: () => new Map(), issueSources: () => sources });
      const bookId = '2026-07-18-addwarn1';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'AddWarn1' }));

      const result = await requestOrdersRoute(layer, `/api/orders/${bookId}/items?project=gotu`, mutation('POST', {
        items: [{ issue: 'GOTU-1', lane: 'A' }, { issue: 'GOTU-2', lane: 'A' }],
      }));

      expect(result.status).toBe(200);
      expect((result.body['items'] as unknown[])).toHaveLength(2);
      const warnings = result.body['warnings'] as Array<{ code: string; issues?: string[] }>;
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.code).toBe('tracker-not-connected');
      expect(warnings[0]!.issues).toEqual(['GOTU-1', 'GOTU-2']);
    });

    it('add-warnings.ac2: a lookup that finds an open issue leaves warnings empty', async () => {
      const root = gitFixture();
      const states = new Map<string, OrderIssueState>();
      const lookUpIssues = vi.fn(async (ids: readonly string[]) => {
        for (const id of ids) states.set(id, { issue: id, open: true, parked: false });
      });
      const layer = makeOrdersRouteLayer({
        stateRoot: () => root,
        issueLookup: issueLookup(states),
        hasPrd: () => true,
        lookUpIssues,
      });
      const bookId = '2026-07-18-addwarn2';
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'AddWarn2' }));

      const result = await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }],
      }));

      expect(lookUpIssues).toHaveBeenCalledWith(['PAN-1']);
      expect(result.status).toBe(200);
      expect(result.body['warnings']).toEqual([]);
    });

    it('add-warnings.ac4: the add route sends no lookup call for a test-injected issueLookup', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: () => new Map(), hasPrd: () => true });
      const bookId = '2026-07-18-addwarn4';
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'AddWarn4' }));

      await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }],
      }));

      expect(mockLookUpOrderIssues).not.toHaveBeenCalled();
    });

    it('add-warnings.ac5: GET /api/orders looks up a draft book\'s issue and skips an archived book\'s', async () => {
      const root = gitFixture();
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, hasPrd: () => true });

      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: '2026-07-18-draft', name: 'Draft' }));
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-draft/items', mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }],
      }));
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: '2026-07-18-archived', name: 'Archived' }));
      await requestOrdersRoute(layer, '/api/orders/2026-07-18-archived/items', mutation('POST', {
        items: [{ issue: 'PAN-2', lane: 'A' }],
      }));
      await setStatus(root, '2026-07-18-archived', 'complete');

      mockLookUpOrderIssues.mockClear();
      await requestOrdersRoute(layer, '/api/orders');

      expect(mockLookUpOrderIssues).toHaveBeenCalledTimes(1);
      const [ids] = mockLookUpOrderIssues.mock.calls[0]!;
      expect(ids).toContain('PAN-1');
      expect(ids).not.toContain('PAN-2');
    });

    it('closed-add-warning.ac1: a ready book holding landed PAN-1 warns once, not blocks, for a newly added closed PAN-2', async () => {
      const root = gitFixture();
      const states = new Map<string, OrderIssueState>();
      states.set('PAN-1', { issue: 'PAN-1', open: false, parked: false });
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true });
      const bookId = '2026-07-18-closed-ready';
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'ClosedReady' }));
      await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }],
      }));
      await setStatus(root, bookId, 'ready');

      states.set('PAN-2', { issue: 'PAN-2', open: false, parked: false });
      const result = await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
        items: [{ issue: 'PAN-2', lane: 'A' }],
      }));

      expect(result.status).toBe(200);
      expect(result.body['warnings']).toEqual([{ code: 'issue-not-open', issue: 'PAN-2', message: 'PAN-2 is already closed, so nothing will start for it.' }]);
      const validation = result.body['validation'] as { blocks: unknown[] };
      expect(validation.blocks).toEqual([]);
    });

    it('closed-add-warning.ac2: a draft book with a closed added issue gives exactly one warning', async () => {
      const root = gitFixture();
      const states = new Map<string, OrderIssueState>();
      states.set('PAN-1', { issue: 'PAN-1', open: false, parked: false });
      const layer = makeOrdersRouteLayer({ stateRoot: () => root, issueLookup: issueLookup(states), hasPrd: () => true });
      const bookId = '2026-07-18-closed-draft';
      await requestOrdersRoute(layer, '/api/orders', mutation('POST', { id: bookId, name: 'ClosedDraft' }));

      const result = await requestOrdersRoute(layer, `/api/orders/${bookId}/items`, mutation('POST', {
        items: [{ issue: 'PAN-1', lane: 'A' }],
      }));

      expect(result.status).toBe(200);
      expect(result.body['warnings']).toEqual([{ code: 'issue-not-open', issue: 'PAN-1', message: 'PAN-1 is already closed, so nothing will start for it.' }]);
    });
  });

  describe('PAN-6943: PRDs in the work project', () => {
    it('route-cross-project-prd.ac1-ac3: list, single-book and start agree, and removing the work project\'s PRD blocks only that issue', async () => {
      const rootA = gitFixture();
      const rootB = mkdtempSync(join(tmpdir(), 'pan-orders-prd-b-'));
      roots.push(rootB);
      const gotu = { name: 'Gotu', path: rootA } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(rootA));

      mkdirSync(join(rootA, 'drafts'), { recursive: true });
      writeFileSync(join(rootA, 'drafts', 'gotu-1.md'), '# PRD\n', 'utf8');
      writeFileSync(join(rootA, 'drafts', 'gotu-2.md'), '# PRD\n', 'utf8');
      mkdirSync(join(rootB, 'drafts'), { recursive: true });
      writeFileSync(join(rootB, 'drafts', 'gotu-3.md'), '# PRD\n', 'utf8');

      const BEE = { key: 'bee', name: 'Bee' };
      const sources: OrderIssueSources = {
        bookProject: { key: 'gotu', name: 'Gotu' },
        bookTracker: () => null,
        ownerOf: () => ({ key: 'gotu', name: 'Gotu' }),
        workProjectOf: (issueId) => (issueId === 'GOTU-3' ? BEE : { key: 'gotu', name: 'Gotu' }),
        workPlanDirOf: (issueId) => (issueId === 'GOTU-3' ? rootB : null),
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: { key: 'gotu', name: 'Gotu' } }),
        lookupFailure: () => null,
      };
      const states = new Map<string, OrderIssueState>([
        ['GOTU-1', { issue: 'GOTU-1', open: true, parked: false }],
        ['GOTU-2', { issue: 'GOTU-2', open: true, parked: false }],
        ['GOTU-3', { issue: 'GOTU-3', open: true, parked: false }],
      ]);
      const startOrderBook = vi.fn(async () => ({ runId: 'RUN-6943' }));
      const layer = makeOrdersRouteLayer({ issueLookup: issueLookup(states), issueSources: () => sources, startOrderBook });

      const bookId = '2026-12-21-cross-project';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'Cross project' }));
      await requestOrdersRoute(layer, `/api/orders/${bookId}/items?project=gotu`, mutation('POST', {
        items: [{ issue: 'GOTU-1', lane: 'B' }, { issue: 'GOTU-2', lane: 'B' }, { issue: 'GOTU-3', lane: 'B' }],
      }));

      const list = await requestOrdersRoute(layer, '/api/orders?project=gotu');
      const listBook = (list.body['books'] as Array<Record<string, unknown>>).find((candidate) => candidate['id'] === bookId);
      const single = await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);

      // ac1
      expect(listBook?.['itemReadiness']).toEqual({
        'GOTU-1': { hasPrd: true },
        'GOTU-2': { hasPrd: true },
        'GOTU-3': { hasPrd: true },
      });
      expect((listBook?.['validation'] as { blocks: Array<{ code: string }> }).blocks.map((f) => f.code)).not.toContain('missing-prd');

      // ac2
      expect(single.body['itemReadiness']).toEqual(listBook?.['itemReadiness']);
      expect(single.body['validation']).toEqual(listBook?.['validation']);
      const start = await requestOrdersRoute(layer, `/api/orders/${bookId}/start?project=gotu`, mutation('POST'));
      expect(start.status).toBe(200);

      // ac3
      rmSync(join(rootB, 'drafts', 'gotu-3.md'));
      const afterRemoval = await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);
      const validation = afterRemoval.body['validation'] as { blocks: Array<{ code: string; issue: string; message: string }> };
      const missingPrd = validation.blocks.filter((finding) => finding.code === 'missing-prd');
      expect(missingPrd).toHaveLength(1);
      expect(missingPrd[0]!.issue).toBe('GOTU-3');
      expect(missingPrd[0]!.message).toContain(rootA);
      expect(missingPrd[0]!.message).toContain(rootB);
    });

    it('route-cross-project-prd.ac4: server-sources.ac5 still holds with the cross-project wiring in place', async () => {
      const root = gitFixture();
      const gotu = { name: 'Gotu', path: root } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : null));
      mockGetProjectPanPaths.mockReturnValue(panPaths(root));

      const sources: OrderIssueSources = {
        bookProject: { key: 'gotu', name: 'Gotu' },
        bookTracker: () => null,
        ownerOf: () => ({ key: 'gotu', name: 'Gotu' }),
        workProjectOf: () => ({ key: 'gotu', name: 'Gotu' }),
        workPlanDirOf: () => null,
        homeStatusOf: () => ({ kind: 'unclaimed' }),
        trackerOf: () => ({ status: 'connected', tracker: 'linear', project: { key: 'gotu', name: 'Gotu' } }),
        lookupFailure: () => null,
      };
      const issueSources = vi.fn(() => sources);
      const layer = makeOrdersRouteLayer({ issueSources });
      const bookId = '2026-12-21-sources-once';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'Sources once' }));

      issueSources.mockClear();
      await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);
      expect(issueSources).toHaveBeenCalledTimes(1);
    });

    it('route-cross-project-prd.ac5: the real createOrderIssueSources finds the work project\'s PRD', async () => {
      const rootA = gitFixture();
      const repoB = mkdtempSync(join(tmpdir(), 'pan-orders-prd-repo-b-'));
      const panB = mkdtempSync(join(tmpdir(), 'pan-orders-prd-pan-b-'));
      roots.push(repoB, panB);
      const gotu = { name: 'Gotu', path: rootA } as ProjectConfig;
      const bee = { name: 'Bee', path: repoB } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'gotu' ? gotu : key === 'bee' ? bee : null));
      mockGetProjectPanPaths.mockImplementation((path: string) => panPaths(path === repoB ? panB : rootA));

      mkdirSync(join(rootA, 'drafts'), { recursive: true });
      writeFileSync(join(rootA, 'drafts', 'gotu-1.md'), '# PRD\n', 'utf8');
      mkdirSync(join(panB, 'drafts'), { recursive: true });
      writeFileSync(join(panB, 'drafts', 'bee-3.md'), '# PRD\n', 'utf8');

      const resolveProjectFromIssueSync = (issueId: string) => (issueId.startsWith('BEE')
        ? { projectKey: 'bee', projectName: 'Bee', projectPath: repoB, linearTeam: null }
        : { projectKey: 'gotu', projectName: 'Gotu', projectPath: rootA, linearTeam: null });

      const states = new Map<string, OrderIssueState>([
        ['GOTU-1', { issue: 'GOTU-1', open: true, parked: false }],
        ['BEE-3', { issue: 'BEE-3', open: true, parked: false }],
      ]);
      const layer = makeOrdersRouteLayer({
        issueLookup: issueLookup(states),
        issueSources: (book) => createOrderIssueSources(book, { resolveProjectFromIssueSync, getProjectSync: mockGetProjectSync }),
      });

      const bookId = '2026-12-21-real-wiring';
      await requestOrdersRoute(layer, '/api/orders?project=gotu', mutation('POST', { id: bookId, name: 'Real wiring' }));
      await requestOrdersRoute(layer, `/api/orders/${bookId}/items?project=gotu`, mutation('POST', {
        items: [{ issue: 'GOTU-1', lane: 'B' }, { issue: 'BEE-3', lane: 'B' }],
      }));

      const single = await requestOrdersRoute(layer, `/api/orders/${bookId}?project=gotu`);

      expect((single.body['itemReadiness'] as Record<string, { hasPrd: boolean }>)['BEE-3']?.hasPrd).toBe(true);
      const validation = single.body['validation'] as {
        blocks: Array<{ code: string }>;
        warns: Array<{ code: string; issue: string }>;
      };
      expect(validation.blocks.map((finding) => finding.code)).not.toContain('missing-prd');
      expect(validation.warns.some((warning) => warning.code === 'foreign-project' && warning.issue === 'BEE-3')).toBe(true);
    });
  });
});
