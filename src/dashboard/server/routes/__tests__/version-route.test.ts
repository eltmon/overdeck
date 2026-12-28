/** PAN-7787: `GET /api/version` also says which newer version the update manager already knows of. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const manager = vi.hoisted(() => ({
  created: 0,
  fails: false,
  snapshot: { phase: 'idle', currentVersion: '0.102.0', targetVersion: null as string | null },
}));

vi.mock('../../../../lib/update-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/update-manager.js')>()),
  UpdateManager: class {
    constructor() { manager.created += 1; }
    getSnapshot() {
      if (manager.fails) throw new Error('no snapshot');
      return manager.snapshot;
    }
  },
}));
vi.mock('../../../../lib/supervisor.js', () => ({ getSupervisorUrl: () => null }));

import { metaRouteLayer } from '../misc/meta.js';
import { getUpdateManager } from '../misc/updates.js';

async function readVersion(): Promise<{ status: number; body: { newerVersion?: string | null } }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/version'));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(metaRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const body = response.body as { body?: Uint8Array } | null;
  return { status: response.status, body: JSON.parse(body?.body ? new TextDecoder().decode(body.body) : '{}') };
}

describe('GET /api/version (PAN-7787)', () => {
  beforeEach(() => {
    manager.fails = false;
    manager.snapshot = { phase: 'idle', currentVersion: '0.102.0', targetVersion: null };
  });

  // The route module keeps its one manager, so this test comes first.
  it('answers null before any check, and creates no update manager', async () => {
    await expect(readVersion()).resolves.toMatchObject({ status: 200, body: { newerVersion: null } });
    expect(manager.created).toBe(0);
  });

  it('answers the version the manager found, also while it checks and after a failed check', async () => {
    await getUpdateManager();
    for (const phase of ['available', 'checking', 'error']) {
      manager.snapshot = { phase, currentVersion: '0.102.0', targetVersion: '0.103.0' };
      await expect(readVersion(), phase).resolves.toMatchObject({ status: 200, body: { newerVersion: '0.103.0' } });
    }
  });

  it('answers null when the found version is the running one', async () => {
    manager.snapshot = { phase: 'current', currentVersion: '0.102.0', targetVersion: '0.102.0' };
    await expect(readVersion()).resolves.toMatchObject({ status: 200, body: { newerVersion: null } });
  });

  it('still answers 200 when the manager throws', async () => {
    manager.fails = true;
    await expect(readVersion()).resolves.toMatchObject({ status: 200, body: { newerVersion: null } });
  });
});
