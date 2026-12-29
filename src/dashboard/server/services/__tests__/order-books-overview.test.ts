import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook, OrderBookItem } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrderIssueSources } from '../../../../lib/orders/issue-sources.js';
import type { OrderIssueLookup } from '../../../../lib/orders/types.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { getOrdersPayload } from '../../routes/orders.js';
import { createOrderBooksOverview, type OrderBooksOverviewDeps } from '../order-books-overview.js';

const at = '2026-12-27T12:00:00.000Z';
const MINUTE = 60_000;

function item(issue: string, extra: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...extra };
}

function book(name: string, status: OrderBook['status'], items: OrderBookItem[]): OrderBook {
  return { id: `2026-12-27-${name}`, name, status, settings: { laneAConcurrency: 1, posture: 'open' }, items, createdAt: at, updatedAt: at };
}

/** Issues ending in 9 are closed, those ending in 0 have no row, every other one is open. */
const issueLookup: OrderIssueLookup = (ids) => new Map(ids.map((id) => id.toUpperCase()).filter((id) => !id.endsWith('0'))
  .map((id) => [id, { issue: id, open: !id.endsWith('9'), parked: false }]));

function sourcesOf(key: string): OrderIssueSources {
  const project = { key, name: key };
  return {
    bookProject: project,
    bookTracker: () => ({ status: 'connected', tracker: 'github', project }),
    ownerOf: () => project,
    workProjectOf: () => project,
    workPlanDirOf: () => null,
    homeStatusOf: () => ({ kind: 'unclaimed' }),
    trackerOf: () => ({ status: 'connected', tracker: 'github', project }),
    lookupFailure: () => null,
  };
}

interface Fixture {
  projects: Array<{ key: string; config: ProjectConfig }>;
  /** Books, or a read of its own, by plan directory. */
  books: Map<string, OrderBook[] | (() => Promise<OrderBook[]>)>;
  stamps: Map<string, { mtimeMs: number; size: number }>;
}

function project(key: string, path = `/p/${key}`): { key: string; config: ProjectConfig } {
  return { key, config: { name: key.toUpperCase(), path } as ProjectConfig };
}

function overviewOf(fixture: Fixture, overrides: Partial<OrderBooksOverviewDeps> = {}) {
  const deps = {
    listProjects: vi.fn(async () => fixture.projects),
    panDirOf: vi.fn((config: ProjectConfig) => `${config.path}/.pan`),
    readIndexStamp: vi.fn(async (panDir: string) => fixture.stamps.get(panDir) ?? null),
    readBooks: vi.fn(async (panDir: string) => {
      const found = fixture.books.get(panDir) ?? [];
      return typeof found === 'function' ? found() : found;
    }),
    issueSources: ({ key }: { key: string }) => sourcesOf(key),
    lookUpIssues: vi.fn(async () => {}),
    issueLookup,
    storeStarted: () => true,
    readLandings: async () => new Map(),
    prdLookup: () => () => true,
    ...overrides,
  };
  // `undefined` in `overrides` asks for the live read.
  return { deps, overview: createOrderBooksOverview(Object.fromEntries(Object.entries(deps).filter(([, dep]) => dep !== undefined))) };
}

function twoProjects(): Fixture {
  return {
    projects: [project('one'), project('two'), project('three')],
    books: new Map([
      ['/p/one/.pan', [book('alpha', 'ready', [item('ONE-1')])]],
      ['/p/two/.pan', [book('beta', 'draft', [item('TWO-1')]), book('old', 'complete', [item('TWO-9')])]],
    ]),
    stamps: new Map([['/p/one/.pan', { mtimeMs: 1, size: 10 }], ['/p/two/.pan', { mtimeMs: 1, size: 20 }]]),
  };
}

const roots: string[] = [];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('order books of all projects', () => {
  it('lists the books of two projects and nothing for a third', async () => {
    const { overview, deps } = overviewOf(twoProjects());

    const { books, reading, failed } = await overview.read(null);

    expect({ reading, failed }).toEqual({ reading: 0, failed: [] });
    expect(books.map(({ name, project: key, projectName, phase }) => [name, key, projectName, phase])).toEqual([
      ['alpha', 'one', 'ONE', 'active'],
      ['beta', 'two', 'TWO', 'draft'],
      ['old', 'two', 'TWO', 'archived'],
    ]);
    // An archived book carries its issues and nothing that costs a read.
    expect(books[2]).toEqual({ id: '2026-12-27-old', name: 'old', project: 'two', projectName: 'TWO', phase: 'archived', queuePosition: null, finished: false, items: [{ issue: 'TWO-9' }] });
    expect(books[0]).not.toHaveProperty('itemReadiness');
    expect(books[0]).not.toHaveProperty('prerequisiteTerminal');
    // The tracker is asked in the background, and never for an archived book.
    expect(deps.lookUpIssues).toHaveBeenCalledWith(['ONE-1', 'TWO-1'], expect.objectContaining({ lane: 'background', timeoutMs: 400 }));
  });

  it('lists a shared plan home once', async () => {
    const fixture = twoProjects();
    fixture.projects = [project('one'), { key: 'twin', config: { name: 'Twin', path: '/p/one' } as ProjectConfig }];
    const { overview, deps } = overviewOf(fixture);

    const { books } = await overview.read(null);

    expect(books.map(({ project: key }) => key)).toEqual(['one']);
    expect(deps.readBooks).toHaveBeenCalledTimes(1);
  });

  it('does not read a known project again on the next opening', async () => {
    const fixture = twoProjects();
    fixture.projects = [...fixture.projects.slice(0, 2), ...Array.from({ length: 498 }, (_, index) => project(`empty-${index}`))];
    const { overview, deps } = overviewOf(fixture);
    await overview.read(null);
    expect(deps.readBooks).toHaveBeenCalledTimes(500);
    deps.readBooks.mockClear();
    deps.readIndexStamp.mockClear();
    deps.panDirOf.mockClear();

    vi.advanceTimersByTime(9 * MINUTE);
    const { books } = await overview.read(null);

    expect(books).toHaveLength(3);
    expect(deps.readBooks).not.toHaveBeenCalled();
    expect(deps.panDirOf).not.toHaveBeenCalled();
    expect(deps.readIndexStamp.mock.calls.map(([panDir]) => panDir)).toEqual(['/p/one/.pan', '/p/two/.pan']);
  });

  it('reads a project again after its index changed, and after ten minutes', async () => {
    const fixture = twoProjects();
    const { overview, deps } = overviewOf(fixture);
    await overview.read(null);
    deps.readBooks.mockClear();

    fixture.books.set('/p/one/.pan', [book('alpha', 'ready', [item('ONE-1')]), book('gamma', 'draft', [])]);
    fixture.stamps.set('/p/one/.pan', { mtimeMs: 1, size: 11 });
    expect((await overview.read(null)).books.map(({ name }) => name)).toEqual(['alpha', 'gamma', 'beta', 'old']);
    expect(deps.readBooks.mock.calls).toEqual([['/p/one/.pan']]);

    // A first book in a project without books shows after ten minutes at the latest.
    fixture.books.set('/p/three/.pan', [book('delta', 'draft', [])]);
    expect((await overview.read(null)).books.map(({ name }) => name)).not.toContain('delta');
    vi.advanceTimersByTime(10 * MINUTE);
    expect((await overview.read(null)).books.map(({ name }) => name)).toContain('delta');
    expect(deps.readBooks).toHaveBeenCalledTimes(4);
  });

  it('shows the first book of a project at once when this server made it', async () => {
    const fixture = twoProjects();
    const { overview } = overviewOf(fixture);
    await overview.read(null);

    fixture.books.set('/p/three/.pan', [book('first', 'draft', [])]);
    overview.bookCreated('/p/three/.pan');

    expect((await overview.read(null)).books.map(({ name }) => name)).toContain('first');
  });

  it('answers within the limit while a project is still being read', async () => {
    const fixture = twoProjects();
    let finish: (books: OrderBook[]) => void = () => {};
    fixture.books.set('/p/three/.pan', () => new Promise((resolve) => { finish = resolve; }));
    const { overview, deps } = overviewOf(fixture);

    const first = overview.read(null);
    await vi.advanceTimersByTimeAsync(400);
    expect(await first).toMatchObject({ reading: 1, failed: [], books: [{ name: 'alpha' }, { name: 'beta' }, { name: 'old' }] });

    // The next answer joins the running read instead of starting another.
    const second = overview.read(null);
    await vi.advanceTimersByTimeAsync(0);
    finish([book('late', 'draft', [])]);
    expect(await second).toMatchObject({ reading: 0 });
    expect((await overview.read(null)).books.map(({ name }) => name)).toContain('late');
    expect(deps.readBooks.mock.calls.filter(([panDir]) => panDir === '/p/three/.pan')).toHaveLength(1);
  });

  it('keeps the old books while a project is read again', async () => {
    const fixture = twoProjects();
    const { overview } = overviewOf(fixture);
    await overview.read(null);

    fixture.books.set('/p/one/.pan', () => new Promise(() => {}));
    fixture.stamps.set('/p/one/.pan', { mtimeMs: 2, size: 10 });
    const again = overview.read(null);
    await vi.advanceTimersByTimeAsync(400);

    expect(await again).toMatchObject({ reading: 0, books: [{ name: 'alpha' }, { name: 'beta' }, { name: 'old' }] });
  });

  it('reads at most eight projects at once', async () => {
    let running = 0;
    let most = 0;
    const fixture: Fixture = { projects: Array.from({ length: 30 }, (_, index) => project(`p${index}`)), books: new Map(), stamps: new Map() };
    const { overview } = overviewOf(fixture, {
      readBooks: async () => {
        most = Math.max(most, running += 1);
        await Promise.resolve();
        running -= 1;
        return [];
      },
    });

    expect(await overview.read(null)).toEqual({ books: [], reading: 0, failed: [] });
    expect(most).toBe(8);
  });

  it('names a project that cannot be read and keeps the others', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pan-order-books-'));
    roots.push(root);
    const good = book('good', 'draft', [item('GOOD-1')]);
    const write = (key: string, id: string, text: string) => {
      mkdirSync(join(root, key, '.pan', 'orders'), { recursive: true });
      writeFileSync(join(root, key, '.pan', 'orders', `${id}.json`), text);
    };
    write('good', good.id, JSON.stringify(good));
    write('broken', '2026-12-27-bad', '{bad json');
    mkdirSync(join(root, 'empty'));
    const projects = ['good', 'broken', 'empty', 'gone', 'nohome'].map((key) => project(key, join(root, key)));
    const { overview } = overviewOf({ projects, books: new Map(), stamps: new Map() }, {
      panDirOf: (config) => {
        if (config.name === 'NOHOME') throw new Error('Project pan_records.repo "infra" not found');
        return join(config.path, '.pan');
      },
      // The live reads, so the files above decide.
      readBooks: undefined,
      readIndexStamp: undefined,
    });

    const { books, reading, failed } = await overview.read(null);

    expect(books.map(({ name }) => name)).toEqual(['good']);
    expect(reading).toBe(0);
    expect(failed).toHaveLength(3);
    expect(failed).toEqual(expect.arrayContaining([
      { project: 'nohome', projectName: 'NOHOME', message: 'Project pan_records.repo "infra" not found' },
      { project: 'broken', projectName: 'BROKEN', message: expect.stringContaining('Could not parse order book 2026-12-27-bad') },
      { project: 'gone', projectName: 'GONE', message: `The folder ${join(root, 'gone')} does not exist` },
    ]));
  });

  it('shows a repaired project at the next opening', async () => {
    const fixture = twoProjects();
    fixture.books.set('/p/one/.pan', async () => { throw new Error('Order book index references missing book'); });
    const { overview } = overviewOf(fixture);
    expect((await overview.read(null)).failed).toHaveLength(1);

    fixture.books.set('/p/one/.pan', [book('alpha', 'ready', [])]);

    expect(await overview.read(null)).toMatchObject({ failed: [], books: [{ name: 'alpha' }, { name: 'beta' }, { name: 'old' }] });
  });

  it('drops the books of a project that is gone', async () => {
    const fixture = twoProjects();
    const { overview } = overviewOf(fixture);
    await overview.read(null);

    fixture.projects = fixture.projects.filter(({ key }) => key !== 'two');

    expect((await overview.read(null)).books.map(({ name }) => name)).toEqual(['alpha']);
  });

  it('gives the same phase, position and finished as the read of the one project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pan-order-books-'));
    roots.push(root);
    const books = [
      book('done', 'ready', [item('ONE-9')]),
      book('first', 'ready', [item('ONE-1')]),
      book('second', 'ready', [item('ONE-2', { prereqs: ['ONE-19'] })]),
      book('draft', 'draft', [item('ONE-3')]),
    ];
    mkdirSync(join(root, '.pan', 'orders'), { recursive: true });
    for (const entry of books) writeFileSync(join(root, '.pan', 'orders', `${entry.id}.json`), JSON.stringify(entry));
    writeFileSync(join(root, '.pan', 'orders', 'index.json'), JSON.stringify(books.map(({ id, name, status, updatedAt }) => ({ id, name, status, updatedAt }))));
    const { overview } = overviewOf({ projects: [project('one', root)], books: new Map(), stamps: new Map() }, { readBooks: undefined, readIndexStamp: undefined });

    const single = await getOrdersPayload({ stateRoot: () => join(root, '.pan'), issueLookup });
    const all = await overview.read(null);

    const facts = (rows: ReadonlyArray<{ id: string; phase: string; queuePosition: number | null; finished: boolean }>) =>
      rows.map(({ id, phase, queuePosition, finished }) => ({ id, phase, queuePosition, finished }));
    expect(facts(all.books)).toEqual(facts((single.body as { books: Parameters<typeof facts>[0] }).books));
    expect(facts(all.books).map(({ phase, queuePosition, finished }) => [phase, queuePosition, finished])).toEqual([
      ['queued', null, true], ['active', 1, false], ['queued', 2, false], ['draft', null, false],
    ]);
  });

  it('leaves out the validation of a draft with an unknown issue', async () => {
    const fixture = twoProjects();
    fixture.books.set('/p/two/.pan', [
      book('known', 'draft', [item('TWO-1')]),
      book('unknown', 'draft', [item('TWO-2'), item('TWO-10')]),
    ]);
    const { overview } = overviewOf(fixture);

    const rows = (await overview.read(null)).books;

    expect(rows.find(({ name }) => name === 'known')?.validation).toEqual({ blocks: [], warns: [] });
    expect(rows.find(({ name }) => name === 'unknown')).not.toHaveProperty('validation');
    // Only a draft can be queued.
    expect(rows.find(({ name }) => name === 'alpha')).not.toHaveProperty('validation');

    const starting = overviewOf(fixture, { storeStarted: () => false });
    expect((await starting.overview.read(null)).books.every((row) => row.validation === undefined)).toBe(true);
  });

  it('asks once for the PRD of an issue while the project stays known', async () => {
    const fixture = twoProjects();
    fixture.books.set('/p/two/.pan', [book('beta', 'draft', [item('TWO-1', { lane: 'B' })])]);
    const findPrd = vi.fn(() => false);
    const { overview } = overviewOf(fixture, { prdLookup: () => findPrd });

    await overview.read(null);
    const { books } = await overview.read(null);

    expect(books.find(({ name }) => name === 'beta')?.validation?.blocks).toMatchObject([{ code: 'missing-prd', issue: 'TWO-1' }]);
    expect(findPrd).toHaveBeenCalledTimes(1);
  });
});
