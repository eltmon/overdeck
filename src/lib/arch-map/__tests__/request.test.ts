/**
 * PAN-6711 WI-1: buildImpactRequest over a temp project directory.
 * Project lookups are mocked; the map store and validation are real.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectsMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
}));
vi.mock('../../projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../projects.js')>('../../projects.js');
  return { ...actual, ...projectsMocks };
});

import { buildImpactRequest, SINCE_ERROR } from '../request.js';
import type { ImpactQuery } from '../request.js';

const GOOD_MAP = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  boxes: [{ id: 'cli', label: 'CLI', paths: [{ globs: ['src/cli/**'] }] }],
};

let root: string;
let project: string;

function query(overrides: Partial<ImpactQuery> = {}): ImpactQuery {
  return {
    projectKey: 'demo',
    planHome: project,
    map: { name: null },
    issues: [],
    plans: [],
    ranges: ['main..HEAD'],
    repo: null,
    since: null,
    now: () => new Date('2026-12-18T00:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6711-request-'));
  project = join(root, 'demo');
  mkdirSync(join(project, '.pan', 'maps'), { recursive: true });
  writeFileSync(join(project, '.pan', 'maps', 'architecture.map.json'), JSON.stringify(GOOD_MAP));
  projectsMocks.getProjectSync.mockReset();
  projectsMocks.getProjectSync.mockImplementation((key: string) => (key === 'demo' ? { name: 'demo', path: project } : null));
  projectsMocks.resolveProjectFromIssueSync.mockReset();
  projectsMocks.resolveProjectFromIssueSync.mockImplementation((id: string) =>
    id.startsWith('PAN-') ? { projectKey: 'demo', projectName: 'demo', projectPath: project } : { projectKey: 'other', projectName: 'other', projectPath: root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('buildImpactRequest', () => {
  it('returns unknown-project for an unregistered key', async () => {
    expect(await buildImpactRequest(query({ projectKey: 'nope' }))).toEqual({ ok: false, error: { kind: 'unknown-project' } });
  });

  it('collects a bad issue token and a three-dot range into one invalid-input result', async () => {
    const result = await buildImpactRequest(query({ issues: ['x'], ranges: ['a...b'] }));
    expect(result).toEqual({
      ok: false,
      error: { kind: 'invalid-input', errors: ['cannot read "x" as an issue id', '"a...b" is not a commit range (a..b)'] },
    });
  });

  it('refuses an issue that belongs to another project', async () => {
    const result = await buildImpactRequest(query({ issues: ['min-3'], ranges: [] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('invalid-input');
    expect(result.error).toEqual({ kind: 'invalid-input', errors: [expect.stringContaining('belongs to project')] });
  });

  it('refuses a since more than 90 days back', async () => {
    const result = await buildImpactRequest(query({ ranges: [], since: '400d' }));
    expect(result).toEqual({ ok: false, error: { kind: 'invalid-input', errors: [SINCE_ERROR] } });
    expect(SINCE_ERROR).toBe('since takes <n>d, <n>h or a date at most 90 days back');
  });

  it('refuses a repo the project does not have', async () => {
    const result = await buildImpactRequest(query({ repo: 'api' }));
    expect(result).toEqual({ ok: false, error: { kind: 'invalid-input', errors: ['repo "api" is not a repo of demo: demo'] } });
  });

  it('refuses a query with nothing to compute', async () => {
    const result = await buildImpactRequest(query({ ranges: [] }));
    expect(result).toEqual({
      ok: false,
      error: { kind: 'invalid-input', errors: ['nothing to compute: name an issue, a plan file or a range, or pass since'] },
    });
  });

  it('returns map-unavailable for a map name with no file', async () => {
    const result = await buildImpactRequest(query({ map: { name: 'missing' } }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('map-unavailable');
    expect(result.error).toEqual({ kind: 'map-unavailable', errors: [expect.stringContaining('missing.map.json')] });
  });

  it('builds a request with uppercased issues, the default map and parsed since', async () => {
    const result = await buildImpactRequest(query({ issues: ['pan-12'], since: '7d' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ctx).toEqual({ repoKeys: ['demo'] });
    expect(result.request).toMatchObject({
      projectKey: 'demo',
      projectPath: project,
      planHome: project,
      issues: ['PAN-12'],
      ranges: ['main..HEAD'],
      repo: null,
      since: { raw: '7d', iso: '2026-12-11T00:00:00.000Z' },
      mapFile: join(project, '.pan', 'maps', 'architecture.map.json'),
    });
    expect(result.request.map.name).toBe('architecture');
  });

  it('reads a map from an explicit file', async () => {
    const file = join(root, 'elsewhere.map.json');
    writeFileSync(file, JSON.stringify(GOOD_MAP));
    const result = await buildImpactRequest(query({ map: { file } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.mapFile).toBe(file);
  });
});
