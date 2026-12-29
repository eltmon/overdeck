import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createOrdersCommand,
  fetchDashboardOrderPhases,
  formatBook,
  formatBookList,
  runOrdersAdd,
  runOrdersArchive,
  runOrdersCreate,
  runOrdersList,
  runOrdersListPreferServer,
  runOrdersMove,
  runOrdersQueue,
  runOrdersRemove,
  runOrdersShow,
  runOrdersStart,
  runOrdersUnarchive,
  runOrdersUnqueue,
} from '../../../src/cli/commands/orders.js';
import { runOrdersItem } from '../../../src/cli/commands/orders-edit.js';
import { addItems, createBook, setStatus } from '../../../src/lib/orders/writer.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';

// Mock config so fetchDashboardOrderPhases never reads a real dashboard config file.
vi.mock('../../../src/lib/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/config.js')>()),
  getDashboardApiUrl: vi.fn(() => 'http://localhost:3011'),
}));

const { mockGetProjectSync, mockGetProjectPanPaths, mockStartFlywheelRun, mockFindProjectByPath } = vi.hoisted(() => ({
  mockGetProjectSync: vi.fn(),
  mockGetProjectPanPaths: vi.fn(),
  mockStartFlywheelRun: vi.fn(),
  mockFindProjectByPath: vi.fn(),
}));

vi.mock('../../../src/lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/pan-dir/paths.js')>();
  return {
    ...actual,
    getProjectPanPaths: (root: string) => mockGetProjectPanPaths(root) ?? actual.getProjectPanPaths(root),
  };
});

vi.mock('../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/projects.js')>();
  return {
    ...actual,
    getProjectSync: mockGetProjectSync,
    findProjectByPath: mockFindProjectByPath,
  };
});

vi.mock('../../../src/cli/commands/flywheel.js', () => ({
  startFlywheelRun: mockStartFlywheelRun,
}));

// PAN-7099: start tests that do not inject `headroomWarnings` get no lines, never the machine's real usage.
vi.mock('../../../src/lib/plan-usage/headroom.js', () => ({ cliHeadroomWarnings: async () => [] }));

const roots: string[] = [];
const at = '2026-07-18T12:00:00.000Z';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const TEMPLATE = join(process.cwd(), `.test-orders-cli-${process.pid}-template`);

/** A repository with one pushed commit, and its origin at `<root>-origin.git`. */
function buildRepository(root: string, options: { projectFiles?: boolean } = {}): void {
  const origin = `${root}-origin.git`;
  mkdirSync(root, { recursive: true });
  git(['init'], root);
  git(['config', 'user.name', 'Orders CLI Test'], root);
  git(['config', 'user.email', 'orders-cli@example.com'], root);
  writeFileSync(join(root, 'README.md'), 'orders cli fixture\n', 'utf8');
  git(['add', 'README.md'], root);
  if (options.projectFiles !== false) {
    mkdirSync(join(root, '.pan', 'notes'), { recursive: true });
    writeFileSync(join(root, '.pan', 'notes', 'fixture.md'), 'fixture\n', 'utf8');
    git(['add', '.pan/notes/fixture.md'], root);
  }
  git(['commit', '-m', 'seed'], root);
  git(['branch', '-M', 'main'], root);
  // A bare clone, not a push: an agent pane's git guard refuses a push to any `main`.
  execFileSync('git', ['clone', '-q', '--bare', root, origin], { encoding: 'utf8' });
  git(['remote', 'add', 'origin', origin], root);
  git(['fetch', '-q', 'origin'], root);
  git(['branch', '-q', '--set-upstream-to=origin/main', 'main'], root);
}

/** The repository is built once for the file and copied per test (PAN-2421). */
function gitFixture(options: { projectFiles?: boolean } = {}): string {
  const root = join(process.cwd(), `.test-orders-cli-${process.pid}-${roots.length}`);
  roots.push(root, `${root}-origin.git`);
  if (options.projectFiles === false) {
    buildRepository(root, options);
  } else {
    cpSync(TEMPLATE, root, { recursive: true });
    cpSync(`${TEMPLATE}-origin.git`, `${root}-origin.git`, { recursive: true });
    const config = join(root, '.git', 'config');
    writeFileSync(config, readFileSync(config, 'utf8').replace(`${TEMPLATE}-origin.git`, `${root}-origin.git`), 'utf8');
  }
  return join(root, '.pan');
}

/** A `.pan` folder outside any repository, for tests that only read books. */
function plainFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'orders-cli-'));
  roots.push(root);
  return join(root, '.pan');
}

/**
 * Puts a book on disk without a commit. An order command commits and pushes, about 20 git processes
 * each, so a test runs only the commands that it is about (PAN-2421).
 */
async function prepareBook(panDir: string, name: string, issues: string[] = [], status?: Parameters<typeof setStatus>[2]): ReturnType<typeof createBook> {
  let book = await createBook(panDir, { id: `2026-07-18-${name.toLowerCase().replaceAll(' ', '-')}`, name });
  if (issues.length > 0) {
    book = await addItems(panDir, book.id, issues.map((issue, i) => ({ issue, lane: 'A', order: i + 1, prereqs: [], reVerify: false })), 'operator', at);
  }
  return status ? setStatus(panDir, book.id, status) : book;
}

beforeAll(() => { buildRepository(TEMPLATE); });
afterAll(() => {
  for (const path of [TEMPLATE, `${TEMPLATE}-origin.git`]) rmSync(path, { recursive: true, force: true });
});

beforeEach(() => {
  mockGetProjectSync.mockReset().mockReturnValue(null);
  mockGetProjectPanPaths.mockReset().mockReturnValue(undefined);
  mockStartFlywheelRun.mockReset();
  mockFindProjectByPath.mockReset().mockReturnValue(null);
});

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pan orders commands', () => {
  it('creates, adds after an anchor, shows, moves, removes, lists, and starts a book', async () => {
    const panDir = gitFixture();
    const deps = {
      panDir,
      now: () => new Date(at),
      actor: 'operator',
    };
    const created = await runOrdersCreate('Refactor Campaign', deps);
    expect(created.id).toBe('2026-07-18-refactor-campaign');

    await addItems(panDir, created.id, [
      { issue: 'PAN-1', lane: 'B', order: 1, prereqs: [], reVerify: false },
      { issue: 'PAN-3', lane: 'B', order: 2, prereqs: [], reVerify: false },
    ], 'operator', at);
    const added = await runOrdersAdd(created.id, ['PAN-2'], {
      lane: 'B',
      after: 'PAN-1',
      reverify: true,
    }, deps);
    expect(added.items.map(({ issue, lane, order, reVerify }) => ({ issue, lane, order, reVerify }))).toEqual([
      { issue: 'PAN-1', lane: 'B', order: 1, reVerify: false },
      { issue: 'PAN-2', lane: 'B', order: 2, reVerify: true },
      { issue: 'PAN-3', lane: 'B', order: 3, reVerify: false },
    ]);

    const shown = await runOrdersShow(created.id, deps);
    expect(formatBook(shown)).toContain('"issue": "PAN-2"');
    const listing = runOrdersList({ ...deps, issueLookup: () => new Map() });
    expect(formatBookList(listing.books, listing.phases)).toContain('2026-07-18-refactor-campaign');

    const moved = await runOrdersMove(created.id, 'PAN-3', { lane: 'A', order: 1 }, deps);
    expect(moved.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ issue: 'PAN-3', lane: 'A', order: 1 }),
    ]));

    const removed = await runOrdersRemove(created.id, 'PAN-1', deps);
    expect(removed.items.map((item) => item.issue)).toEqual(['PAN-3', 'PAN-2']);

    const startOrderBook = vi.fn(async () => ({ runId: 'RUN-99' }));
    // PAN-6057 preflight-orders.ac2: the headroom line prints and the start still resolves.
    const line = 'Headroom: Codex weekly limit at 91% (resets Sat 4:00 PM). The run starts anyway.';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(runOrdersStart(created.id, { ...deps, startOrderBook, headroomWarnings: async () => [line] }))
        .resolves.toEqual({ runId: 'RUN-99' });
      expect(log.mock.calls.some(([text]) => String(text).includes(line))).toBe(true);
    } finally {
      log.mockRestore();
    }
    expect(startOrderBook).toHaveBeenCalledWith(created.id);
  });

  it('rejects duplicate membership and names the owning non-complete book', async () => {
    const panDir = gitFixture();
    await createBook(panDir, { id: '2026-07-18-first', name: 'First', createdAt: at });
    await createBook(panDir, { id: '2026-07-18-second', name: 'Second', createdAt: at });
    await addItems(panDir, '2026-07-18-first', [{
      issue: 'PAN-7',
      lane: 'A',
      order: 1,
      prereqs: [],
      reVerify: false,
    }], 'operator', at);

    await expect(runOrdersAdd('2026-07-18-second', ['PAN-7'], {}, { panDir, actor: 'operator' }))
      .rejects.toThrow('Issue PAN-7 already belongs to non-complete order book 2026-07-18-first');
  });

  it('registers every documented verb and option in Commander help', () => {
    const command = createOrdersCommand();
    expect(command.commands.map((child) => child.name())).toEqual([
      'create',
      'list',
      'show',
      'add',
      'remove',
      'move',
      'queue',
      'unqueue',
      'archive',
      'unarchive',
      'start',
      'rename',
      'set',
      'pause',
      'resume',
      'item',
      'preview',
      'candidates',
      'check',
      'add-epic',
    ]);
    for (const child of command.commands) {
      expect(child.options.map((option) => option.long)).toContain('--project');
    }
    const add = command.commands.find((child) => child.name() === 'add')!;
    expect(add.options.map((option) => option.long)).toEqual(['--lane', '--after', '--reverify', '--prereqs', '--plan-at-pickup', '--wait-for-release', '--member-project', '--project']);
    const move = command.commands.find((child) => child.name() === 'move')!;
    expect(move.options.map((option) => option.long)).toEqual(['--lane', '--order', '--project']);
    const list = command.commands.find((child) => child.name() === 'list')!;
    expect(list.options.map((option) => option.long)).toEqual(['--project', '--json']);
    const show = command.commands.find((child) => child.name() === 'show')!;
    expect(show.options.map((option) => option.long)).toEqual(['--project', '--json']);
    const help = command.helpInformation();
    expect(help).toContain('Move a queued order book back to draft');
    expect(help).toContain('Archive an order book and free its issues');
    expect(help).toContain('Restore an archived order book as a draft');
  });

  it('add --prereqs --plan-at-pickup stores both on the item', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Prereqs Campaign', deps);
    const added = await runOrdersAdd(created.id, ['PAN-2'], { prereqs: 'pan-1, PAN-3', planAtPickup: true }, deps);
    expect(added.items[0]).toMatchObject({ issue: 'PAN-2', prereqs: ['PAN-1', 'PAN-3'], planAtPickup: true });
  });

  it('cli-add-warnings.ac4: add prints the book to stdout alone and the check line to stderr', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const created = await runOrdersCreate('Add Warnings Book', deps);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir }));
    mockGetProjectSync.mockImplementation((key: string) => (key === 'p' ? ({ path: '/fake/p' } as ProjectConfig) : null));

    const command = createOrdersCommand();
    await command.parseAsync(['add', created.id, 'PAN-1', '--project', 'p'], { from: 'user' });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(logSpy.mock.calls[0]![0] as string) as { id: string };
    expect(printed.id).toBe(created.id);
    // No dashboard runs in this test, so the check could not run — one stderr
    // line proves the split (book on stdout, warnings on stderr); the other
    // is the PAN-6945 committed-write line from a seeded fixture.
    const errorLines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(errorLines).toHaveLength(2);
    expect(errorLines.some((line) => line.includes('Could not check the added issues'))).toBe(true);
    expect(errorLines.some((line) => /^Order book committed on main \([0-9a-f]{7}\) and pushed to origin\/main\.$/.test(line))).toBe(true);
    expect(process.exitCode).not.toBe(1);
  });

  it('list --json prints the books as JSON', async () => {
    const panDir = plainFixture();
    const created = await prepareBook(panDir, 'JSON Campaign');
    // The dashboard answers for this book. Otherwise the command asks a dashboard that runs on this machine,
    // and starts the shared issue service when the answer does not match.
    const fetchMock = vi.fn(async () => Response.json({ books: [{ id: created.id, phase: 'draft' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const command = createOrdersCommand();
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir }));
    mockGetProjectSync.mockImplementation((key: string) => (key === 'p' ? ({ path: '/fake/p' } as ProjectConfig) : null));
    await command.parseAsync(['list', '--project', 'p', '--json'], { from: 'user' });
    const printed = JSON.parse(logSpy.mock.calls.at(-1)![0] as string) as Array<{ id: string }>;
    expect(printed.map((book) => book.id)).toContain(created.id);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('refuses an argument that list does not take and does not run it (PAN-7812)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const command = createOrdersCommand();
    // A command that is already built does not take exitOverride() over from its parent.
    command.commands.find((child) => child.name() === 'list')!
      .exitOverride()
      .configureOutput({ writeErr: () => {} });

    await expect(command.parseAsync(['list', 'extra'], { from: 'user' }))
      .rejects.toMatchObject({ code: 'commander.excessArguments' });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('resolves --project through the projects registry regardless of cwd', async () => {
    const otherRoot = gitFixture();
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));

    const created = await runOrdersCreate('Cross Project', {
      projectKey: 'other-project',
      now: () => new Date(at),
    });
    expect(created.id).toBe('2026-07-18-cross-project');
    const listing = runOrdersList({ projectKey: 'other-project', issueLookup: () => new Map() });
    expect(formatBookList(listing.books, listing.phases)).toContain('2026-07-18-cross-project');
  });

  it('throws Unknown project for an unregistered --project key', () => {
    mockGetProjectSync.mockReturnValue(null);
    expect(() => runOrdersList({ projectKey: 'ghost-project' })).toThrow('Unknown project: ghost-project');
  });

  it('exits non-zero with an unknown --project key from the command line', async () => {
    mockGetProjectSync.mockReturnValue(null);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const command = createOrdersCommand();
    await command.parseAsync(['list', '--project', 'ghost-project'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown project: ghost-project'));
  });

  it('queues a draft book to ready through the write door', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const created = await runOrdersCreate('Queueable', deps);
    expect(created.status).toBe('draft');

    const queued = await runOrdersQueue(created.id, deps);
    expect(queued.status).toBe('ready');
    expect((await runOrdersShow(created.id, deps)).status).toBe('ready');
  });

  it('rejects queueing a non-draft book', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const created = await prepareBook(panDir, 'Already queued', [], 'ready');

    await expect(runOrdersQueue(created.id, deps))
      .rejects.toThrow(`Order book ${created.id} must be draft before it can be queued`);
  });

  it('unqueue moves a ready book to draft and commits', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const created = await prepareBook(panDir, 'Unqueueable', [], 'ready');

    await expect(runOrdersUnqueue(created.id, deps)).resolves.toMatchObject({ status: 'draft' });
    expect((await runOrdersShow(created.id, deps)).status).toBe('draft');
    expect(git(['log', '-1', '--format=%s'], dirname(panDir))).toBe(`chore(orders): unqueue order book ${created.id}`);
  });

  it('archive refuses a book that is already archived', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const created = await runOrdersCreate('Archivable', deps);
    await runOrdersArchive(created.id, deps);
    expect(git(['log', '-1', '--format=%s'], dirname(panDir))).toBe(`chore(orders): archive order book ${created.id}`);
    const before = await runOrdersShow(created.id, deps);

    await expect(runOrdersArchive(created.id, deps))
      .rejects.toThrow(`Order book ${created.id} must be draft or queued before it can be archived`);
    expect(await runOrdersShow(created.id, deps)).toEqual(before);
  });

  it('unarchive restores a complete book as draft', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const created = await prepareBook(panDir, 'Restorable', ['PAN-1'], 'complete');

    await expect(runOrdersUnarchive(created.id, deps)).resolves.toMatchObject({ status: 'draft' });
    expect(git(['log', '-1', '--format=%s'], dirname(panDir))).toBe(`chore(orders): unarchive order book ${created.id}`);
  });

  it('unarchive refuses when an issue belongs to another non-archived book', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at) };
    const old = await prepareBook(panDir, 'Old', ['PAN-1'], 'complete');
    const fresh = await prepareBook(panDir, 'Fresh', ['PAN-1'], 'ready');

    await expect(runOrdersUnarchive(old.id, deps))
      .rejects.toThrow(`Order book ${old.id} cannot be restored: PAN-1 already belongs to order book ${fresh.id}`);
    expect((await runOrdersShow(old.id, deps)).status).toBe('complete');
  });

  it('list shows active, queued #2, draft and archived', async () => {
    const panDir = plainFixture();
    const deps = { panDir, now: () => new Date(at) };
    const ids: string[] = [];
    for (const [name, issue, status] of [
      ['First', 'PAN-1', 'ready'], ['Second', 'PAN-2', 'ready'], ['Third', 'PAN-3', undefined], ['Fourth', 'PAN-4', 'complete'],
    ] as const) {
      ids.push((await prepareBook(panDir, name, [issue], status)).id);
    }
    const lookupWithClosed = (closed: string[]) => (requested: string[]) => new Map(requested.map((issue) => [
      issue.toUpperCase(),
      { issue: issue.toUpperCase(), open: !closed.includes(issue.toUpperCase()), parked: false },
    ] as const));
    const listLines = (closed: string[]) => {
      const { books, phases } = runOrdersList({ ...deps, issueLookup: lookupWithClosed(closed) });
      return formatBookList(books, phases).split('\n');
    };
    const phaseOf = (lines: string[], id: string) =>
      lines.find((line) => line.startsWith(id))!.slice(id.length).trim().split(/\s{2,}/)[0];

    const lines = listLines([]);
    expect(lines[0]).toMatch(/^ID\s+Phase\s+Items\s+Name/);
    expect(lines[0]).not.toContain('Status');
    expect(phaseOf(lines, ids[0]!)).toBe('active');
    expect(phaseOf(lines, ids[1]!)).toBe('queued #2');
    expect(phaseOf(lines, ids[2]!)).toBe('draft');
    expect(phaseOf(lines, ids[3]!)).toBe('archived');

    const linesWithFirstFinished = listLines(['PAN-1']);
    expect(phaseOf(linesWithFirstFinished, ids[0]!)).toBe('queued (finished)');
    expect(phaseOf(linesWithFirstFinished, ids[1]!)).toBe('active');
  });

  describe('runOrdersListPreferServer', () => {
    it('prints the server phases when the dashboard answers for the same books', async () => {
      const otherRoot = plainFixture();
      const otherProject = { path: '/fake/server-phases-project' } as ProjectConfig;
      mockGetProjectSync.mockImplementation((key: string) => (key === 'server-phases-project' ? otherProject : null));
      mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));
      const deps = { projectKey: 'server-phases-project', now: () => new Date(at) };
      const ids: string[] = [];
      for (const [name, issue] of [['First', 'PAN-1'], ['Second', 'PAN-2']] as const) {
        ids.push((await prepareBook(otherRoot, name, [issue])).id);
      }
      const serverPhases = new Map<string, { phase: 'active' | 'queued'; queuePosition: number | null; finished: boolean }>([
        [ids[0]!, { phase: 'queued', queuePosition: null, finished: true }],
        [ids[1]!, { phase: 'active', queuePosition: 1, finished: false }],
      ]);
      const fetchServerPhases = vi.fn(async () => ({ bookIds: [...ids], phases: serverPhases }));

      const { books, phases } = await runOrdersListPreferServer({ ...deps, fetchServerPhases });

      expect(fetchServerPhases).toHaveBeenCalledOnce();
      const lines = formatBookList(books, phases).split('\n');
      expect(lines.find((line) => line.startsWith(ids[0]!))).toContain('queued (finished)');
      expect(lines.find((line) => line.startsWith(ids[1]!))).toContain('active');
    });

    it('derives phases locally when the dashboard does not answer', async () => {
      const panDir = plainFixture();
      const deps = { panDir, now: () => new Date(at), issueLookup: () => new Map() };
      const created = await prepareBook(panDir, 'Solo', ['PAN-1'], 'ready');
      const fetchServerPhases = vi.fn(async () => null);

      const { phases } = await runOrdersListPreferServer({ ...deps, fetchServerPhases });

      expect(phases.get(created.id)).toMatchObject({ phase: 'active' });
    });

    it('derives phases locally when the server lists different book ids', async () => {
      const panDir = plainFixture();
      const deps = { panDir, now: () => new Date(at), issueLookup: () => new Map() };
      const created = await prepareBook(panDir, 'Solo', ['PAN-1'], 'ready');
      const fetchServerPhases = vi.fn(async () => ({ bookIds: ['not-this-book'], phases: new Map() }));

      const { phases } = await runOrdersListPreferServer({ ...deps, fetchServerPhases });

      expect(phases.get(created.id)).toMatchObject({ phase: 'active' });
    });
  });

  describe('fetchDashboardOrderPhases', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns null after 3000ms when the fetch never settles until aborted', async () => {
      const fetchImpl = vi.fn((_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as unknown as typeof fetch;

      const resultPromise = fetchDashboardOrderPhases(undefined, { fetchImpl, timeoutMs: 3000 });
      let settled = false;
      resultPromise.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(resultPromise).resolves.toBeNull();
      expect(settled).toBe(true);
    });
  });

  it('queues a book in another registered project via --project from an unrelated cwd', async () => {
    const otherRoot = gitFixture();
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));

    const created = await runOrdersCreate('Cross Queue', {
      projectKey: 'other-project',
      now: () => new Date(at),
    });
    const queued = await runOrdersQueue(created.id, { projectKey: 'other-project' });
    expect(queued.status).toBe('ready');
    expect((await runOrdersShow(created.id, { projectKey: 'other-project' })).status).toBe('ready');
  });

  it('starts the Flywheel with cwd set to the selected --project, not the caller cwd', async () => {
    const otherRoot = gitFixture();
    const otherProject = { path: '/fake/other-project' } as ProjectConfig;
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? otherProject : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));
    mockStartFlywheelRun.mockResolvedValue({ runId: 'RUN-CLI-CROSS' });

    const created = await runOrdersCreate('Cross Start', {
      projectKey: 'other-project',
      now: () => new Date(at),
    });

    await expect(runOrdersStart(created.id, { projectKey: 'other-project' }))
      .resolves.toEqual({ runId: 'RUN-CLI-CROSS' });
    expect(mockStartFlywheelRun).toHaveBeenCalledWith({ cwd: '/fake/other-project', orders: created.id, projectPath: '/fake/other-project' });
  });

  // PAN-5601: a running flywheel gets the book, and the CLI says so instead of "Flywheel started".
  it('prints the delivery when the book went to an already-running flywheel', async () => {
    const otherRoot = gitFixture();
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? { path: '/fake/other-project' } as ProjectConfig : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));
    mockStartFlywheelRun.mockResolvedValue({ runId: 'conv-flywheel', delivered: 'running-conversation' });
    const created = await runOrdersCreate('Running Start', { projectKey: 'other-project', now: () => new Date(at) });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await createOrdersCommand().parseAsync(['start', created.id, '--project', 'other-project'], { from: 'user' });

    expect(logSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      `Flywheel already running; sent order book ${created.id} to conversation conv-flywheel`,
    ]);
    logSpy.mockRestore();
  });

  it('exits non-zero when the book cannot be delivered to the running flywheel', async () => {
    const otherRoot = gitFixture();
    mockGetProjectSync.mockImplementation((key: string) => (key === 'other-project' ? { path: '/fake/other-project' } as ProjectConfig : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir: otherRoot }));
    mockStartFlywheelRun.mockRejectedValue(new Error('Flywheel message not delivered (pan orders start): pane gone'));
    const created = await runOrdersCreate('Dropped Start', { projectKey: 'other-project', now: () => new Date(at) });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await createOrdersCommand().parseAsync(['start', created.id, '--project', 'other-project'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('pane gone'));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Flywheel started'));
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = undefined;
  });
});

/**
 * #4108: order books are committed on `main` in the plan home, so the verb
 * pushes them too (`pushPlanArtifacts`), or local main drifts ahead of origin.
 * Real git against the fixture's local bare remote.
 */
describe('pan orders pushes its order-book commits', () => {
  const originOf = (panDir: string): string => `${dirname(panDir)}-origin.git`;
  const originMain = (panDir: string): string => git(['rev-parse', 'main'], originOf(panDir));

  function commitElsewhere(panDir: string, rel: string, content: string): void {
    const other = `${dirname(panDir)}-other`;
    roots.push(other);
    execFileSync('git', ['clone', '-q', '-b', 'main', originOf(panDir), other], { encoding: 'utf8' });
    git(['config', 'user.name', 'Orders CLI Test'], other);
    git(['config', 'user.email', 'orders-cli@example.com'], other);
    writeFileSync(join(other, rel), content, 'utf8');
    git(['add', '--', rel], other);
    git(['commit', '-q', '-m', 'feat: land elsewhere'], other);
    // Origin fetches the commit; see gitFixture for why nothing is pushed here.
    git(['fetch', '-q', other, 'main:main'], originOf(panDir));
  }

  it('pushes every write verb commit to origin main', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };

    const created = await runOrdersCreate('Pushed', deps);
    expect(originMain(panDir)).toBe(git(['rev-parse', 'HEAD'], home));
    expect(git(['ls-tree', '-r', '--name-only', 'main', '--', '.pan/orders'], originOf(panDir))).toContain(created.id);

    await runOrdersAdd(created.id, ['PAN-1'], {}, deps);
    await runOrdersQueue(created.id, deps);
    expect(originMain(panDir)).toBe(git(['rev-parse', 'HEAD'], home));
    expect(git(['log', '-1', '--format=%s', 'main'], originOf(panDir))).toBe(`chore(orders): queue order book ${created.id}`);
  });

  it('replays the order-book commit onto a moved origin without forcing', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    commitElsewhere(panDir, 'README.md', 'moved on origin\n');
    const moved = originMain(panDir);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const created = await runOrdersCreate('Replayed', deps);

    const tip = originMain(panDir);
    expect(git(['rev-list', '--count', `${moved}..${tip}`], originOf(panDir))).toBe('1');
    expect(git(['show', `${tip}:README.md`], originOf(panDir))).toBe('moved on origin');
    expect(git(['ls-tree', '-r', '--name-only', tip, '--', '.pan/orders'], originOf(panDir))).toContain(created.id);
    expect(git(['rev-parse', 'HEAD'], home)).toBe(tip);
    expect(errorSpy.mock.calls.map((call) => String(call[0])))
      .toContain(`Order book committed on main (${tip.slice(0, 7)}) and pushed to origin/main.`);
  });

  it('warns and leaves origin alone when local main carries a commit outside .pan/', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const before = originMain(panDir);
    writeFileSync(join(home, 'README.md'), 'unpushed operator work\n', 'utf8');
    git(['commit', '-q', '-am', 'feat: unpushed operator work'], home);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runOrdersCreate('Held back', deps);

    expect(originMain(panDir)).toBe(before);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('README.md'));
  });
});

/**
 * PAN-6945: `pan orders` write verbs commit and push only when
 * `decideProjectArtifactCommit` allows it; otherwise the book stays local.
 */
describe('PAN-6945 commit decision', () => {
  it('keeps create and item local and untracked when the upstream holds no project file', async () => {
    const panDir = gitFixture({ projectFiles: false });
    const home = dirname(panDir);
    const origin = `${home}-origin.git`;
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const beforeHead = git(['rev-parse', 'HEAD'], home);
    const beforeOriginMain = git(['rev-parse', 'main'], origin);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const created = await runOrdersCreate('Kept Local', deps);
    await addItems(panDir, created.id, [{ issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false }], 'operator', at);
    await runOrdersItem(created.id, 'PAN-1', { prereqs: 'PAN-2' }, deps);

    expect(git(['rev-parse', 'HEAD'], home)).toBe(beforeHead);
    expect(git(['rev-parse', 'main'], origin)).toBe(beforeOriginMain);
    const status = git(['status', '--porcelain', '--', '.pan/orders'], home);
    expect(status.length).toBeGreaterThan(0);
    expect(status.split('\n').every((line) => line.startsWith('??'))).toBe(true);
    expect(errorSpy.mock.calls.some((call) =>
      String(call[0]).includes('not committed: origin/main has no committed Overdeck project files'))).toBe(true);
  });

  it('keeps local when commit_project_artifacts is false', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    mockFindProjectByPath.mockReturnValue({ name: 'x', path: home, commit_project_artifacts: false } as ProjectConfig);
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const beforeHead = git(['rev-parse', 'HEAD'], home);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runOrdersCreate('Config Off', deps);

    expect(git(['rev-parse', 'HEAD'], home)).toBe(beforeHead);
    expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('commit_project_artifacts is false'))).toBe(true);
  });

  it('commits, pushes and prints the committed line while stdout stays the book JSON', async () => {
    const panDir = gitFixture();
    const deps = { panDir, now: () => new Date(at), actor: 'operator' };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const created = await runOrdersCreate('Committed Line', deps);

    const committedLines = errorSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => /^Order book committed on main \([0-9a-f]{7}\) and pushed to origin\/main\.$/.test(line));
    expect(committedLines).toHaveLength(1);
    expect(created.id).toBe('2026-07-18-committed-line');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('PAN-6961: keeps local and names the resolved project when the plan home is registered as another project with commit true', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    mockGetProjectSync.mockImplementation((key: string) =>
      (key === 'app' ? ({ name: 'app', path: '/fake/app', commit_project_artifacts: false } as ProjectConfig) : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir }));
    mockFindProjectByPath.mockReturnValue({ name: 'infra', path: home, commit_project_artifacts: true } as ProjectConfig);
    const beforeHead = git(['rev-parse', 'HEAD'], home);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runOrdersCreate('Owner', { projectKey: 'app', now: () => new Date(at) });

    expect(git(['rev-parse', 'HEAD'], home)).toBe(beforeHead);
    expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('commit_project_artifacts is false for project app'))).toBe(true);
  });

  it('PAN-6961: commits when the resolved project is true even though the plan home is registered as another project with commit false', async () => {
    const panDir = gitFixture();
    const home = dirname(panDir);
    mockGetProjectSync.mockImplementation((key: string) =>
      (key === 'app' ? ({ name: 'app', path: '/fake/app', commit_project_artifacts: true } as ProjectConfig) : null));
    mockGetProjectPanPaths.mockImplementation(() => ({ panDir }));
    mockFindProjectByPath.mockReturnValue({ name: 'infra', path: home, commit_project_artifacts: false } as ProjectConfig);
    const beforeHead = git(['rev-parse', 'HEAD'], home);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runOrdersCreate('Owner', { projectKey: 'app', now: () => new Date(at) });

    expect(git(['rev-parse', 'HEAD'], home)).not.toBe(beforeHead);
  });
});
