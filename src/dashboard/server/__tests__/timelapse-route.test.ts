/** PAN-6669 WI-9: the timelapse data routes (PRD D6, D7). */
import { HttpServerResponse } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

import { requiredScopeFor } from '../route-scopes.js';
import { handleTimelapseRead } from '../routes/timelapse.js';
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
