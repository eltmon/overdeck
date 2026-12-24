/**
 * PAN-7005 WI-1: `pan orders add-epic` must commit the plan directory the
 * route actually wrote (`resolveOrdersStateRoot`, under `project.path`), not
 * the routed directory `panDirFor` resolves for other `pan orders` verbs.
 * Unlike orders-add-epic.test.ts, this file keeps the real resolvers so a
 * regression that reunifies the two roots (PAN-5608) would fail here.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  commitOrders: vi.fn(async () => undefined),
}));

vi.mock('../orders-shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orders-shared.js')>()),
  commitOrders: mocks.commitOrders,
}));

import { runOrdersAddEpic, type EpicBookPreviewBody } from '../orders-add-epic.js';
import { panDirFor } from '../orders-shared.js';
import { resolveOrdersStateRoot } from '../../../dashboard/server/routes/orders.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../../lib/projects.js';

let tmp: string;
let projectsBefore: string | null;

function preview(over: Partial<EpicBookPreviewBody> = {}): EpicBookPreviewBody {
  return {
    epic: 'RTD-1',
    epicTitle: 'Epic',
    hasChildren: true,
    target: { kind: 'new', name: 'Epic' },
    items: [],
    external: [],
    skipped: [],
    laneAConcurrency: 1,
    written: true,
    bookId: 'B',
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  tmp = mkdtempSync(join(tmpdir(), 'pan-7005-commit-root-'));
  mkdirSync(join(tmp, 'proj', 'docs'), { recursive: true });
  mkdirSync(join(tmp, 'outside'), { recursive: true });
  projectsBefore = existsSync(PROJECTS_CONFIG_FILE) ? readFileSync(PROJECTS_CONFIG_FILE, 'utf8') : null;
});

afterEach(() => {
  if (projectsBefore === null) rmSync(PROJECTS_CONFIG_FILE, { force: true });
  else writeFileSync(PROJECTS_CONFIG_FILE, projectsBefore);
  invalidateProjectsConfigCache();
  rmSync(tmp, { recursive: true, force: true });
});

function writeProjectsConfig(withIssueRouting: boolean): void {
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  const base = `projects:\n  routed:\n    name: Routed\n    path: ${join(tmp, 'proj')}\n    issue_prefix: RTD\n`;
  const routing = withIssueRouting
    ? `    issue_routing:\n      - default: true\n        path: ${join(tmp, 'outside')}\n`
    : '';
  writeFileSync(PROJECTS_CONFIG_FILE, base + routing);
  invalidateProjectsConfigCache();
}

describe('runOrdersAddEpic commits the route-written directory (PAN-7005)', () => {
  it('commits the directory the route wrote when the default route is outside the project', async () => {
    writeProjectsConfig(true);
    let stateRoot = '';
    const fetch = vi.fn(async (path: string) => {
      const project = new URL(path, 'http://x').searchParams.get('project')!;
      stateRoot = resolveOrdersStateRoot({}, project).stateRoot;
      return Response.json(preview(), { status: 200 });
    });

    await runOrdersAddEpic('RTD-1', { project: 'routed' }, { fetch });

    expect(stateRoot).toBe(join(tmp, 'proj', '.pan'));
    expect(panDirFor({ projectKey: 'routed' })).not.toBe(stateRoot);
    expect(mocks.commitOrders).toHaveBeenCalledTimes(1);
    expect(mocks.commitOrders).toHaveBeenCalledWith(
      expect.objectContaining({ panDir: stateRoot, projectConfig: expect.objectContaining({ name: 'Routed' }) }),
      'chore(orders): add epic RTD-1 to B',
    );
  });

  it('commits the project directory when no issue_routing is set', async () => {
    writeProjectsConfig(false);
    const fetch = vi.fn(async () => Response.json(preview(), { status: 200 }));

    await runOrdersAddEpic('RTD-1', { project: 'routed' }, { fetch });

    expect(mocks.commitOrders).toHaveBeenCalledTimes(1);
    expect(mocks.commitOrders).toHaveBeenCalledWith(
      expect.objectContaining({ panDir: join(tmp, 'proj', '.pan'), projectConfig: expect.objectContaining({ name: 'Routed' }) }),
      'chore(orders): add epic RTD-1 to B',
    );
  });
});
