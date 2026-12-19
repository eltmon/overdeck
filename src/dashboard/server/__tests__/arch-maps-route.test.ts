/**
 * PAN-6711: the architecture map routes. List and show run over a temp plan
 * home with `.pan/maps/`; project lookups are injected through the route deps.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchMapListResponse, ArchMapShowResponse } from '@overdeck/contracts';

import type { ProjectConfig } from '../../../lib/projects.js';
import { requiredScopeFor } from '../route-scopes.js';
import { handleArchMapList, handleArchMapShow, type ArchMapsRouteDeps } from '../routes/arch-maps.js';

const MAP = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  boxes: [
    { id: 'cli', label: 'CLI', paths: [{ globs: ['src/cli/**'] }] },
    { id: 'lib', label: 'Library', paths: [{ globs: ['src/lib/**'] }] },
  ],
};

let root: string;
let project: string;

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

function writeMap(name: string, body: unknown): void {
  const dir = join(project, '.pan', 'maps');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.map.json`), JSON.stringify(body));
}

function deps(overrides: Partial<ArchMapsRouteDeps> = {}): Partial<ArchMapsRouteDeps> {
  return {
    authorize: vi.fn(() => null),
    project: vi.fn((key: string) => (key === 'demo' ? { path: project, config: { name: 'demo', path: project } as ProjectConfig } : null)),
    planHome: vi.fn((path: string) => path),
    repoKeys: vi.fn(() => ['demo']),
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6711-arch-maps-route-'));
  project = join(root, 'demo');
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('GET /api/projects/:projectKey/maps', () => {
  it('lists the maps sorted by name with architecture as the default', async () => {
    writeMap('services', { ...MAP, name: 'services', title: 'Services' });
    writeMap('architecture', MAP);
    const { status, json } = await read(await handleArchMapList('demo', deps()));
    expect(status).toBe(200);
    const body = json as ArchMapListResponse;
    expect(body.projectKey).toBe('demo');
    expect(body.maps.map((map) => map.name)).toEqual(['architecture', 'services']);
    expect(body.maps[0]).toMatchObject({ title: 'Demo', boxes: 2, errors: [] });
    expect(body.defaultMap).toBe('architecture');
  });

  it('answers no maps and no default when .pan/maps is absent', async () => {
    const { status, json } = await read(await handleArchMapList('demo', deps()));
    expect(status).toBe(200);
    expect(json).toEqual({ projectKey: 'demo', maps: [], defaultMap: null });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const { status, json } = await read(await handleArchMapList('nope', deps()));
    expect(status).toBe(404);
    expect(json).toEqual({ error: 'unknown-project' });
  });

  it('returns the guard response before any read', async () => {
    const refused = HttpServerResponse.text('no', { status: 401 });
    const injected = deps({ authorize: vi.fn(() => refused) });
    expect(await handleArchMapList('demo', injected)).toBe(refused);
    expect(await handleArchMapShow('demo', 'architecture', injected)).toBe(refused);
    expect(injected.project).not.toHaveBeenCalled();
    expect(injected.planHome).not.toHaveBeenCalled();
  });

  it('answers 500 maps-list-failed and logs only the project key when a read throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const injected = deps({ planHome: vi.fn(() => { throw new Error('secret cause'); }) });
    const { status, json } = await read(await handleArchMapList('demo', injected));
    expect(status).toBe(500);
    expect(json).toEqual({ error: 'maps-list-failed' });
    expect(error).toHaveBeenCalledWith('[arch-maps] maps-list failed for demo');
  });
});

describe('GET /api/projects/:projectKey/maps/:mapName', () => {
  it('answers a valid map with its boxes and file', async () => {
    writeMap('architecture', MAP);
    const { status, json } = await read(await handleArchMapShow('demo', 'architecture', deps()));
    expect(status).toBe(200);
    const body = json as ArchMapShowResponse;
    expect(body.file).toBe(join(project, '.pan', 'maps', 'architecture.map.json'));
    expect(body.map.boxes.map((box) => box.id)).toEqual(['cli', 'lib']);
    expect(body.map.boxes[0].paths[0].repo).toBe('demo');
  });

  it('answers 404 map-unavailable for a name that is not a map name', async () => {
    const { status, json } = await read(await handleArchMapShow('demo', '../x', deps()));
    expect(status).toBe(404);
    expect(json).toMatchObject({ error: 'map-unavailable', errors: [expect.stringContaining('must match')] });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const { status, json } = await read(await handleArchMapShow('nope', 'architecture', deps()));
    expect(status).toBe(404);
    expect(json).toEqual({ error: 'unknown-project' });
  });
});

describe('route scopes', () => {
  it('needs read:state for both map routes', () => {
    expect(requiredScopeFor('GET', '/api/projects/demo/maps')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/projects/demo/maps/architecture')).toBe('read:state');
  });
});
