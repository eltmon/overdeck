/** PAN-6669 WI-9, WI-10: the timelapse data and export routes (PRD D6, D7, D15). */
import { HttpServerResponse } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

import { requiredScopeFor } from '../route-scopes.js';
import { readFirstPlayer, timelapsePlayerCandidates } from '../../../lib/timelapse/player-asset.js';
import { handleTimelapseExport, handleTimelapseRead } from '../routes/timelapse.js';
import type { TimelapseBuildResult, TimelapseTarget } from '../services/timelapse-builds.js';

const PROJECT: TimelapseTarget = { kind: 'project', projectKey: 'alpha' };
const PACKED = { format: 'overdeck-timelapse-packed', schemaVersion: 1, paths: [], authors: [], commits: [] } as const;

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

function answering(result: TimelapseBuildResult) {
  return { authorize: vi.fn(() => null), get: vi.fn(async () => result) };
}

describe('handleTimelapseRead', () => {
  it('returns the guard rejection unchanged and never reads', async () => {
    const rejection = HttpServerResponse.text('nope', { status: 401 });
    const get = vi.fn();
    const response = await handleTimelapseRead(PROJECT, { authorize: () => rejection, get });
    expect(response).toBe(rejection);
    expect(get).not.toHaveBeenCalled();
  });

  it('maps each result to its status and body', async () => {
    const cases: Array<[TimelapseBuildResult, number, unknown]> = [
      [{ status: 'ready', headSha: 'abc', forkT: 12, data: PACKED as never }, 200, { status: 'ready', headSha: 'abc', forkT: 12, data: PACKED }],
      [{ status: 'building', phase: 'attribution', startedAt: 5 }, 202, { status: 'building', phase: 'attribution', startedAt: 5 }],
      [{ status: 'failed', error: 'boom' }, 500, { status: 'failed', error: 'boom' }],
      [{ status: 'not-found', error: 'unknown-project' }, 404, { error: 'unknown-project' }],
      [{ status: 'not-found', error: 'workspace-path-missing' }, 404, { error: 'workspace-path-missing' }],
      [{ status: 'not-git' }, 409, { error: 'not-a-git-repo' }],
    ];
    for (const [result, status, json] of cases) {
      expect(await read(await handleTimelapseRead(PROJECT, answering(result)))).toEqual({ status, json });
    }
  });

  it('passes the target through and turns a thrown error into a failed build', async () => {
    const deps = answering({ status: 'not-git' });
    await handleTimelapseRead({ kind: 'workspace', workspaceId: 'ws-1' }, deps);
    expect(deps.get).toHaveBeenCalledWith({ kind: 'workspace', workspaceId: 'ws-1' });
    const thrown = await handleTimelapseRead(PROJECT, { authorize: () => null, get: async () => { throw new Error('kaput'); } });
    expect(await read(thrown)).toEqual({ status: 500, json: { status: 'failed', error: 'kaput' } });
  });
});

describe('timelapse route scopes', () => {
  it('requires read:costs for both data routes', () => {
    expect(requiredScopeFor('GET', '/api/projects/alpha/timelapse')).toBe('read:costs');
    expect(requiredScopeFor('GET', '/api/workspace-registry/ws-1/timelapse')).toBe('read:costs');
  });
});

describe('handleTimelapseExport', () => {
  const READY_DATA = {
    format: 'overdeck-timelapse-packed',
    schemaVersion: 1,
    meta: { title: 'alpha' },
    paths: ['a.ts'],
    authors: ['Ann'],
    commits: [[100, 0, 'c1', [0]]],
    attributes: { c1: { agent: 'agent-pan-12', sessionId: 'sess-secret', conversation: 'conv-name', model: 'm' } },
    tracks: [{ id: 'prs', label: 'Merged PRs', kind: 'markers', points: [{ t: 100, label: 'PAN-12: x (#3)', href: '/issues/PAN-12' }] }],
  };

  it('returns a standalone HTML attachment with the data and the player inlined', async () => {
    const response = await handleTimelapseExport(PROJECT, {
      ...answering({ status: 'ready', headSha: 'abc', forkT: null, data: READY_DATA as never }),
      readPlayer: async () => '/* PLAYER-SOURCE-MARKER */',
    });
    expect(response.status).toBe(200);
    const web = HttpServerResponse.toWeb(response);
    expect(web.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(web.headers.get('content-disposition')).toBe('attachment; filename="alpha-timelapse.html"');
    const html = await web.text();
    expect(html).toContain('<script type="application/json"');
    expect(html).toContain('PLAYER-SOURCE-MARKER');
    expect(html).toContain('agent-pan-12');
    expect(html).not.toContain('sessionId');
    expect(html).not.toContain('sess-secret');
    expect(html).not.toContain('"conversation"');
    expect(html).not.toContain('/issues/');
  });

  it('answers 202 while the target builds', async () => {
    const readPlayer = vi.fn(async () => '');
    const response = await handleTimelapseExport(PROJECT, { ...answering({ status: 'building', phase: 'git', startedAt: 1 }), readPlayer });
    expect(await read(response)).toEqual({ status: 202, json: { status: 'building', phase: 'git', startedAt: 1 } });
    expect(readPlayer).not.toHaveBeenCalled();
  });

  it('requires read:costs for both export routes', () => {
    expect(requiredScopeFor('GET', '/api/projects/alpha/timelapse/export.html')).toBe('read:costs');
    expect(requiredScopeFor('GET', '/api/workspace-registry/ws-1/timelapse/export.html')).toBe('read:costs');
  });
});

describe('readFirstPlayer', () => {
  it('rejects naming every candidate when none exists', async () => {
    const missing = ['/nonexistent/pan-6669/a/timelapse.global.js', '/nonexistent/pan-6669/b/timelapse.global.js'];
    await expect(readFirstPlayer(missing)).rejects.toThrow(missing[0]);
    await expect(readFirstPlayer(missing)).rejects.toThrow(missing[1]);
  });

  it('lists the dist copy before the package build', () => {
    const [first, second] = timelapsePlayerCandidates();
    expect(first).toMatch(/dist[\\/]extensions[\\/]timelapse\.global\.js$/);
    expect(second).toMatch(/packages[\\/]timelapse[\\/]dist[\\/]timelapse\.global\.js$/);
  });
});
