/**
 * PAN-6398 WI-4: `pan orders add-epic` calls POST /api/orders/from-epic,
 * prints the preview and commits the orders directory after a real write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exitCli: vi.fn(async (code: number) => {
    throw new Error(`exit ${code}`);
  }),
  commitOrders: vi.fn(async () => undefined),
  resolveOrdersProject: vi.fn((deps: { projectKey?: string; cwd?: string }) => {
    if (deps.projectKey === 'unknown') throw new Error('Unknown project: unknown');
    return { panDir: '/plans/p/.pan', projectConfig: { path: '/home/dev/project-p' } };
  }),
  listProjectsSync: vi.fn(() => [
    { key: 'other', config: { path: '/home/dev/other' } },
    { key: 'project-p', config: { path: '/home/dev/project-p' } },
  ]),
  getProjectSync: vi.fn((key: string) => (key === 'project-p' ? { path: '/home/dev/project-p' } : null)),
}));

vi.mock('../../exit.js', () => ({ exitCli: mocks.exitCli }));
vi.mock('../orders-shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orders-shared.js')>()),
  commitOrders: mocks.commitOrders,
  resolveOrdersProject: mocks.resolveOrdersProject,
}));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  listProjectsSync: mocks.listProjectsSync,
  getProjectSync: mocks.getProjectSync,
}));

import { runOrdersAddEpic, type EpicBookPreviewBody } from '../orders-add-epic.js';

function preview(over: Partial<EpicBookPreviewBody> = {}): EpicBookPreviewBody {
  return {
    epic: 'PAN-6139',
    epicTitle: 'Connect epic',
    hasChildren: true,
    target: { kind: 'new', name: 'Connect epic' },
    items: ['PAN-6146', 'PAN-6147', 'PAN-6148', 'PAN-6149', 'PAN-6150', 'PAN-6141'].map((issue, index) => ({
      issue,
      title: null,
      position: index + 1,
      prereqs: index === 0 ? [] : [{ label: 'PAN-6146 (dependency)' }],
    })),
    external: [],
    skipped: [],
    laneAConcurrency: 1,
    written: false,
    bookId: null,
    ...over,
  };
}

let logs: string[];
let errors: string[];

beforeEach(() => {
  vi.clearAllMocks();
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errors.push(String(line)); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function fakeFetch(status: number, body: unknown) {
  return vi.fn(async (_path: string, _init: RequestInit) => Response.json(body, { status }));
}

function sentBody(fetch: ReturnType<typeof fakeFetch>): Record<string, unknown> {
  return JSON.parse(String(fetch.mock.calls[0]![1].body)) as Record<string, unknown>;
}

describe('runOrdersAddEpic', () => {
  it('sends dryRun true with --dry-run, prints the preview and does not commit', async () => {
    const fetch = fakeFetch(200, preview());
    await runOrdersAddEpic('PAN-6139', { dryRun: true, project: 'project-p' }, { fetch });
    expect(sentBody(fetch)).toEqual({ epic: 'PAN-6139', dryRun: true });
    const output = logs.join('\n');
    expect(output).toContain('Order book from PAN-6139 (Connect epic) -> new draft book "Connect epic"');
    expect(output).toContain('  2. PAN-6147\n       after PAN-6146 (dependency)');
    expect(output).toContain('Parallel limit: 1. Raise it with pan orders set <new book> --parallel <n>.');
    expect(output.endsWith('Dry run: nothing was written.')).toBe(true);
    expect(mocks.commitOrders).not.toHaveBeenCalled();
  });

  it('sends dryRun false without --dry-run, prints the added line and commits once', async () => {
    const fetch = fakeFetch(200, preview({ written: true, bookId: 'B' }));
    await runOrdersAddEpic('PAN-6139', { project: 'project-p' }, { fetch });
    expect(sentBody(fetch)).toEqual({ epic: 'PAN-6139', dryRun: false });
    expect(logs.join('\n')).toContain('Added 6 issues to B in the parallel lane.');
    expect(mocks.commitOrders).toHaveBeenCalledTimes(1);
    expect(mocks.commitOrders).toHaveBeenCalledWith(
      { panDir: '/home/dev/project-p/.pan', projectConfig: { path: '/home/dev/project-p' } },
      'chore(orders): add epic PAN-6139 to B',
    );
  });

  it('names the project that contains the cwd when --project is absent and commits its plan dir', async () => {
    const fetch = fakeFetch(200, preview({ written: true, bookId: 'B' }));
    await runOrdersAddEpic('PAN-6139', { book: 'B' }, { fetch });
    expect(fetch.mock.calls[0]![0]).toBe('/api/orders/from-epic?project=project-p');
    expect(sentBody(fetch)).toEqual({ epic: 'PAN-6139', bookId: 'B', dryRun: false });
    expect(mocks.getProjectSync).toHaveBeenCalledWith('project-p');
    expect(mocks.commitOrders).toHaveBeenCalledWith(
      { panDir: '/home/dev/project-p/.pan', projectConfig: { path: '/home/dev/project-p' } },
      'chore(orders): add epic PAN-6139 to B',
    );
  });

  it('prints the pan up sentence and exits 1 when the fetch throws', async () => {
    const fetch = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    await expect(runOrdersAddEpic('PAN-6139', { project: 'project-p' }, { fetch })).rejects.toThrow('exit 1');
    expect(errors).toEqual(['The dashboard is not running; start it with `pan up`.']);
    expect(mocks.commitOrders).not.toHaveBeenCalled();
  });

  it('prints the route error and exits 1 on a 409 cycle answer', async () => {
    const fetch = fakeFetch(409, { error: 'dependency cycle: PAN-1 → PAN-2 → PAN-1' });
    await expect(runOrdersAddEpic('PAN-6139', { project: 'project-p' }, { fetch })).rejects.toThrow('exit 1');
    expect(errors).toEqual(['Could not build the order book: dependency cycle: PAN-1 → PAN-2 → PAN-1']);
    expect(mocks.commitOrders).not.toHaveBeenCalled();
  });
});
