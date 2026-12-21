/**
 * PAN-6944 orders-mcp-fields: `add_order_book_issues` and `update_order_book_issue` forward
 * `memberProjects` and `releasePrereqs` to the items routes, which validate them (the
 * OVERDECK_REGISTERED_MEMBERS flag included); and the order-book reads return an item whose home the
 * caller cannot read as `{ issue, status, waitingReason }` only, whatever `?project=` says.
 *
 * The MCP tools run over a DashboardApi fake that calls the real route payload functions on a temp
 * plan directory per project, so each test sees what the dashboard would answer.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projects } = vi.hoisted(() => ({ projects: new Map<string, { name: string; path: string }>() }));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  const prefixes: Record<string, string> = { LIB: 'library', SVC: 'service', DEP: 'deploy' };
  return {
    ...actual,
    getProjectSync: (key: string) => (projects.get(key) ?? null) as never,
    resolveProjectFromIssueSync: (issueId: string) => {
      const key = prefixes[issueId.split('-')[0]!.toUpperCase()];
      const config = key ? projects.get(key) : undefined;
      return key && config ? { projectKey: key, projectName: config.name, projectPath: config.path } : null;
    },
  };
});

vi.mock('../../../../src/lib/overdeck/plan-artifact-commit.js', () => ({
  commitPlanArtifacts: vi.fn(async () => ({ committed: false, reason: 'no repository in this test' })),
  pushPlanArtifacts: vi.fn(async () => ({ pushed: false })),
}));

vi.mock('../../../../src/lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/pan-dir/paths.js')>();
  return { ...actual, getProjectPanPaths: (root: string) => ({ ...actual.getProjectPanPaths(root), panDir: join(root, '.pan') }) };
});

import type { DashboardApi, DashboardApiResponse } from '../../../../src/lib/mcp/dashboard-api.js';
import { ORDER_TOOLS } from '../../../../src/lib/mcp/tools-orders.js';
import { getBookAsync } from '../../../../src/lib/orders/resolver.js';
import { addItems, createBook, setStatus } from '../../../../src/lib/orders/writer.js';
import { orderReadScopeFor, type OrderReadScope } from '../../../../src/dashboard/server/order-read-scope.js';
import {
  getOrderPayload,
  getOrdersPayload,
  getPreviewBriefPayload,
  makeOrdersRouteLayer,
  patchOrderItemPayload,
  postOrderItemsPayload,
  type OrdersRouteDeps,
} from '../../../../src/dashboard/server/routes/orders.js';
import { callTool, connectClient, resultJson, resultText } from './harness.js';

const FLAG = 'OVERDECK_REGISTERED_MEMBERS';
const SCOPES = ['read:state', 'operate'];
const at = '2026-12-20T12:00:00.000Z';
const LIBRARY_BOOK = '2026-12-20-library';
const SERVICE_BOOK = '2026-12-20-service';
const release = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const roots: string[] = [];
const savedEnv = { flag: process.env[FLAG], home: process.env['OVERDECK_HOME'] };
let root = '';

const deps: OrdersRouteDeps = {
  issueLookup: (ids) => new Map(ids.map((id) => [id.toUpperCase(), { issue: id.toUpperCase(), open: true, parked: false }])),
  hasPrd: () => true,
  actor: () => 'test',
};

/** A restricted caller: an isolated work agent of LIB-9, which may read the library project only. */
const restricted = (): OrderReadScope => orderReadScopeFor(null, {
  isolatedCaller: () => ({ agentId: 'agent-lib-9', agentKind: 'agent' }),
  issueOfAgent: () => 'LIB-9',
  issueOfConversation: () => null,
  workProjectOf: (issueId) => (issueId.startsWith('LIB-') ? 'library' : issueId.startsWith('SVC-') ? 'service' : null),
})!;

function panDirOf(key: string): string {
  return join(projects.get(key)!.path, '.pan');
}

/** Answers each order route by calling its payload function, with `scope` standing for the caller's token. */
function routeApi(scope: OrderReadScope | null = null): DashboardApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request(method, path, body) {
      calls.push(`${method} ${path}`);
      const url = new URL(path, 'http://dashboard');
      const project = url.searchParams.get('project') ?? undefined;
      const parts = url.pathname.split('/').slice(3).map(decodeURIComponent);
      const input = (body ?? {}) as Record<string, unknown>;
      let result: { status: number; body: unknown };
      if (method === 'GET' && parts.length === 0) result = await getOrdersPayload(deps, project, scope);
      else if (method === 'GET' && parts.length === 1) result = await getOrderPayload(parts[0]!, deps, project, scope);
      else if (method === 'GET' && parts[1] === 'preview-brief') result = await getPreviewBriefPayload(parts[0]!, deps, project, scope);
      else if (method === 'POST' && parts[1] === 'items') result = await postOrderItemsPayload(parts[0]!, input, deps, project);
      else if (method === 'PATCH' && parts[1] === 'items') result = await patchOrderItemPayload(parts[0]!, parts[2]!, input, deps, project);
      else result = { status: 404, body: { error: 'not found' } };
      return { status: result.status, json: result.body } satisfies DashboardApiResponse;
    },
  };
}

async function stored(key: string, id: string): Promise<OrderBook> {
  const book = await getBookAsync(panDirOf(key), id);
  if (!book) throw new Error(`book ${id} missing`);
  return book;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'tools-orders-members-'));
  roots.push(root);
  process.env['OVERDECK_HOME'] = join(root, 'overdeck-home');
  process.env[FLAG] = '1';
  projects.clear();
  projects.set('library', { name: 'Library', path: join(root, 'library') });
  projects.set('service', { name: 'Service', path: join(root, 'service') });
  projects.set('deploy', { name: 'Deploy', path: join(root, 'deploy') });
  await createBook(panDirOf('library'), { id: LIBRARY_BOOK, name: 'Library', createdAt: at });
  await createBook(panDirOf('service'), { id: SERVICE_BOOK, name: 'Service', createdAt: at });
});

afterEach(() => {
  if (savedEnv.flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedEnv.flag;
  if (savedEnv.home === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = savedEnv.home;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('add_order_book_issues and update_order_book_issue forward the new fields (ac1)', () => {
  it('add_order_book_issues persists a release triple and member projects on the book item', async () => {
    const client = await connectClient(routeApi(), SCOPES, true, ORDER_TOOLS);
    const result = await callTool(client, 'add_order_book_issues', {
      book: LIBRARY_BOOK,
      issues: ['SVC-42'],
      releasePrereqs: [release],
      memberProjects: ['deploy'],
      project: 'library',
    });
    expect(result.isError).toBeFalsy();
    expect((resultJson(result) as OrderBook).items[0]).toMatchObject({ issue: 'SVC-42', releasePrereqs: [release] });
    expect((await stored('library', LIBRARY_BOOK)).items[0]).toMatchObject({
      issue: 'SVC-42',
      memberProjects: ['deploy'],
      releasePrereqs: [release],
    });
  });

  it('update_order_book_issue replaces a supplied list, keeps an omitted one and clears on []', async () => {
    const client = await connectClient(routeApi(), SCOPES, true, ORDER_TOOLS);
    await callTool(client, 'add_order_book_issues', { book: LIBRARY_BOOK, issues: ['SVC-42'], releasePrereqs: [release], memberProjects: ['deploy'], project: 'library' });

    const moved = await callTool(client, 'update_order_book_issue', {
      book: LIBRARY_BOOK, issue: 'SVC-42', releasePrereqs: [{ ...release, tag: 'v2.5.0' }], project: 'library',
    });
    expect(moved.isError).toBeFalsy();
    let item = (await stored('library', LIBRARY_BOOK)).items[0]!;
    expect(item.releasePrereqs).toEqual([{ ...release, tag: 'v2.5.0' }]);
    expect(item.memberProjects).toEqual(['deploy']);

    expect((await callTool(client, 'update_order_book_issue', { book: LIBRARY_BOOK, issue: 'SVC-42', memberProjects: [], project: 'library' })).isError).toBeFalsy();
    item = (await stored('library', LIBRARY_BOOK)).items[0]!;
    expect(item.memberProjects).toBeUndefined();
    expect(item.releasePrereqs).toEqual([{ ...release, tag: 'v2.5.0' }]);
  });

  it('the route refuses a release the server cannot accept, and the tool passes its words back', async () => {
    const client = await connectClient(routeApi(), SCOPES, true, ORDER_TOOLS);
    const result = await callTool(client, 'add_order_book_issues', {
      book: LIBRARY_BOOK, issues: ['SVC-42'], releasePrereqs: [{ ...release, tag: 'v2.*' }], project: 'library',
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('is not an exact tag');
    expect((await stored('library', LIBRARY_BOOK)).items).toEqual([]);
  });

  it('a malformed releasePrereqs never reaches the route', async () => {
    const api = routeApi();
    const client = await connectClient(api, SCOPES, true, ORDER_TOOLS);
    const result = await callTool(client, 'add_order_book_issues', { book: LIBRARY_BOOK, issues: ['SVC-42'], releasePrereqs: ['library:LIB-7:v2.4.0'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('releasePrereqs must be a list of { project, issue, tag }');
    expect(api.calls).toEqual([]);
  });
});

describe('the flag gate reaches the MCP caller (ac4)', () => {
  it('with OVERDECK_REGISTERED_MEMBERS unset, memberProjects or releasePrereqs is refused with an error naming the flag', async () => {
    delete process.env[FLAG];
    const client = await connectClient(routeApi(), SCOPES, true, ORDER_TOOLS);
    for (const args of [{ memberProjects: ['deploy'] }, { releasePrereqs: [release] }]) {
      const result = await callTool(client, 'add_order_book_issues', { book: LIBRARY_BOOK, issues: ['SVC-42'], project: 'library', ...args });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('OVERDECK_REGISTERED_MEMBERS');
    }
    expect((await stored('library', LIBRARY_BOOK)).items).toEqual([]);

    await addItems(panDirOf('library'), LIBRARY_BOOK, [{ issue: 'SVC-42', lane: 'A', order: 1, prereqs: [], reVerify: false }], 'test', at);
    const edit = await callTool(client, 'update_order_book_issue', { book: LIBRARY_BOOK, issue: 'SVC-42', releasePrereqs: [release], project: 'library' });
    expect(edit.isError).toBe(true);
    expect(resultText(edit)).toContain('OVERDECK_REGISTERED_MEMBERS');
    expect((await stored('library', LIBRARY_BOOK)).items[0]!.releasePrereqs).toBeUndefined();
  });

  it('a refused list moves nothing, even beside a lane change', async () => {
    delete process.env[FLAG];
    await addItems(panDirOf('library'), LIBRARY_BOOK, [{ issue: 'SVC-42', lane: 'A', order: 1, prereqs: [], reVerify: false }], 'test', at);
    const client = await connectClient(routeApi(), SCOPES, true, ORDER_TOOLS);
    const edit = await callTool(client, 'update_order_book_issue', { book: LIBRARY_BOOK, issue: 'SVC-42', lane: 'B', releasePrereqs: [release], project: 'library' });
    expect(edit.isError).toBe(true);
    expect(resultText(edit)).toContain('OVERDECK_REGISTERED_MEMBERS');
    expect((await stored('library', LIBRARY_BOOK)).items[0]).toMatchObject({ issue: 'SVC-42', lane: 'A' });
  });
});

describe('order-book reads are scoped to the caller, not to ?project= (ac2, ac3)', () => {
  beforeEach(async () => {
    await addItems(panDirOf('library'), LIBRARY_BOOK, [
      { issue: 'LIB-3', lane: 'A', order: 1, prereqs: [], reVerify: false },
      { issue: 'SVC-42', lane: 'A', order: 2, prereqs: ['LIB-3'], reVerify: false },
    ], 'test', at);
    await setStatus(panDirOf('library'), LIBRARY_BOOK, 'ready');
    await addItems(panDirOf('service'), SERVICE_BOOK, [
      { issue: 'SVC-43', lane: 'A', order: 1, prereqs: [], reVerify: false },
      { issue: 'LIB-4', lane: 'B', order: 1, prereqs: [], reVerify: false },
    ], 'test', at);
  });

  it('a caller without access to service reads SVC-42 in the library book as ID, status and waiting reason only', async () => {
    const client = await connectClient(routeApi(restricted()), SCOPES, true, ORDER_TOOLS);
    const book = resultJson(await callTool(client, 'get_order_book', { book: LIBRARY_BOOK, project: 'library' })) as Record<string, unknown> & {
      items: Array<Record<string, unknown>>;
      itemReadiness: Record<string, unknown>;
      progress: { items: Array<{ issue: string }> };
      validation: { blocks: Array<{ issue: string; message: string }>; warns: Array<{ issue: string; message: string }> };
    };
    const summary = book.items.find((item) => item['issue'] === 'SVC-42');
    expect(summary).toEqual({
      issue: 'SVC-42',
      status: 'open',
      waitingReason: `Issue SVC-42 cannot start because prerequisite LIB-3 has not landed or been parked.`,
    });
    expect(book.items.find((item) => item['issue'] === 'LIB-3')).toMatchObject({ lane: 'A', order: 1, prereqs: [] });
    expect(book.itemReadiness).toEqual({ 'LIB-3': { hasPrd: true } });
    expect(book.progress.items.map((item) => item.issue)).toEqual(['LIB-3']);
    expect(JSON.stringify([...book.validation.blocks, ...book.validation.warns])).not.toContain('SVC-42');

    const brief = resultJson(await callTool(client, 'preview_order_book_brief', { book: LIBRARY_BOOK, project: 'library' })) as { brief: string };
    expect(brief.brief).toContain('LIB-3');
    expect(brief.brief).not.toContain('SVC-42');
  });

  it('an unrestricted caller still reads every item in full', async () => {
    const client = await connectClient(routeApi(null), SCOPES, true, ORDER_TOOLS);
    const book = resultJson(await callTool(client, 'get_order_book', { book: LIBRARY_BOOK, project: 'library' })) as {
      items: Array<Record<string, unknown>>;
      itemReadiness: Record<string, unknown>;
    };
    expect(book.items.find((item) => item['issue'] === 'SVC-42')).toMatchObject({ lane: 'A', order: 2, prereqs: ['LIB-3'] });
    expect(Object.keys(book.itemReadiness).sort()).toEqual(['LIB-3', 'SVC-42']);
  });

  it('changing ?project= never returns an item the caller token cannot read', async () => {
    const client = await connectClient(routeApi(restricted()), SCOPES, true, ORDER_TOOLS);
    const fullItems: Array<Record<string, unknown>> = [];
    for (const project of ['library', 'service']) {
      const listed = resultJson(await callTool(client, 'list_order_books', { project })) as { books: Array<{ items: Array<Record<string, unknown>> }> };
      fullItems.push(...listed.books.flatMap((book) => book.items.filter((item) => 'lane' in item)));
    }
    const serviceBook = resultJson(await callTool(client, 'get_order_book', { book: SERVICE_BOOK, project: 'service' })) as { items: Array<Record<string, unknown>> };
    fullItems.push(...serviceBook.items.filter((item) => 'lane' in item));

    expect(fullItems.map((item) => item['issue']).sort()).toEqual(['LIB-3', 'LIB-4', 'LIB-4']);
    expect(serviceBook.items.find((item) => item['issue'] === 'SVC-43')).toEqual({
      issue: 'SVC-43',
      status: 'open',
      waitingReason: 'The order book is not queued yet',
    });
  });

  it('a restricted caller whose token names no issue reads no item in full', async () => {
    const none = orderReadScopeFor(null, {
      isolatedCaller: () => ({ agentId: 'conv-x', agentKind: 'conversation' }),
      issueOfAgent: () => null,
      issueOfConversation: () => null,
      workProjectOf: () => 'library',
    });
    expect(none).toEqual({ readable: new Set() });
    const client = await connectClient(routeApi(none), SCOPES, true, ORDER_TOOLS);
    const book = resultJson(await callTool(client, 'get_order_book', { book: LIBRARY_BOOK, project: 'library' })) as { items: Array<Record<string, unknown>> };
    expect(book.items.every((item) => !('lane' in item))).toBe(true);
  });

  it('a caller that is not an isolated agent has no scope', () => {
    expect(orderReadScopeFor({ kind: 'internal-token' }, {
      isolatedCaller: () => null,
      issueOfAgent: () => 'LIB-9',
      issueOfConversation: () => null,
      workProjectOf: () => 'library',
    })).toBeNull();
  });
});

/** One GET through the real route layer, as the dashboard serves it. */
async function getThroughLayer(layer: ReturnType<typeof makeOrdersRouteLayer>, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const raw = response.body as { body?: Uint8Array } | null;
  return { status: response.status, body: JSON.parse(raw?.body ? new TextDecoder().decode(raw.body) : '{}') as Record<string, unknown> };
}

function writeSequence(panDir: string, issues: readonly string[]): void {
  mkdirSync(join(panDir, 'backlog'), { recursive: true });
  const nodes = issues.map((issue, index) => ({
    issue, rank: index + 1, size: 'S', importance: 'medium', score: 50, condition: 'ok',
    dependsOn: [], why: `why ${issue}`, gate: 'auto', planning: 'auto',
  }));
  writeFileSync(join(panDir, 'backlog', 'sequence.md'), `# Backlog\n\n\`\`\`json\n${JSON.stringify({
    version: 1, project: 'service', generatedAt: at, model: 'test', pass: 'creation', openCount: nodes.length, nodes, edges: [],
  })}\n\`\`\`\n`, 'utf8');
}

describe('the route layer takes the scope from the credential, never from ?project= (ac3)', () => {
  it('book reads and backlog candidates are scoped for a restricted credential', async () => {
    await addItems(panDirOf('service'), SERVICE_BOOK, [{ issue: 'SVC-43', lane: 'A', order: 1, prereqs: [], reVerify: false }], 'test', at);
    writeSequence(panDirOf('service'), ['SVC-50', 'LIB-60', 'SVC-51']);
    const seen: unknown[] = [];
    const layer = makeOrdersRouteLayer({ ...deps, readScope: (credential) => { seen.push(credential); return restricted(); } });

    const book = await getThroughLayer(layer, `/api/orders/${SERVICE_BOOK}?project=service`);
    expect(book.status).toBe(200);
    expect(book.body['items']).toEqual([{ issue: 'SVC-43', status: 'open', waitingReason: 'The order book is not queued yet' }]);

    const candidates = await getThroughLayer(layer, '/api/orders/backlog-candidates?limit=5&project=service');
    expect((candidates.body['candidates'] as Array<{ issue: string }>).map((node) => node.issue)).toEqual(['LIB-60']);
    expect(seen).toEqual([null, null]);

    const open = makeOrdersRouteLayer({ ...deps, readScope: () => null });
    const all = await getThroughLayer(open, '/api/orders/backlog-candidates?limit=2&project=service');
    expect((all.body['candidates'] as Array<{ issue: string }>).map((node) => node.issue)).toEqual(['SVC-50', 'LIB-60']);
  });
});

describe('order-book reads carry cached release evidence (orders-snapshot-release)', () => {
  beforeEach(async () => {
    await addItems(panDirOf('library'), LIBRARY_BOOK, [
      { issue: 'LIB-3', lane: 'A', order: 1, prereqs: [], reVerify: false },
      { issue: 'SVC-42', lane: 'A', order: 2, prereqs: [], reVerify: false, releasePrereqs: [release] },
    ], 'test', at);
    await setStatus(panDirOf('library'), LIBRARY_BOOK, 'ready');
  });

  const readError = { state: 'error' as const, reason: 'cannot reach origin' };

  it('an unrestricted read attaches the cached state of each release triple by key', async () => {
    const peek = vi.fn(() => readError);
    const result = await getOrderPayload(LIBRARY_BOOK, { ...deps, releaseEvidence: { peek } }, 'library', null);
    expect(result.status).toBe(200);
    expect((result.body as { releaseStates?: unknown }).releaseStates).toEqual({ 'library:LIB-7:v2.4.0': readError });
    expect(peek).toHaveBeenCalledWith(release);
  });

  it('a hidden item keeps its release wait in the waiting reason only, without the reader text, and its evidence is dropped', async () => {
    const result = await getOrderPayload(LIBRARY_BOOK, { ...deps, releaseEvidence: { peek: () => readError } }, 'library', restricted());
    const body = result.body as { items: Array<Record<string, unknown>>; releaseStates?: Record<string, unknown> };
    expect(body.items.find((item) => item['issue'] === 'SVC-42')).toEqual({
      issue: 'SVC-42',
      status: 'open',
      waitingReason: 'Issue SVC-42 cannot start: Cannot read library tags: the read failed.',
    });
    expect(body.releaseStates).toEqual({});
  });

  it('an injected issue lookup without a release cache reads no release evidence', async () => {
    const result = await getOrderPayload(LIBRARY_BOOK, deps, 'library', null);
    expect(result.body).not.toHaveProperty('releaseStates');
  });
});
