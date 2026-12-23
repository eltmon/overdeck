import { describe, expect, it } from 'vitest';

import { buildDashboardHealthResponse } from '../../../src/dashboard/server/health-response.js';
import { getDashboardIdentity } from '../../../src/dashboard/server/identity.js';

describe('dashboard health identity', () => {
  it('identifies the serving process alongside the repository and mode', () => {
    const identity = getDashboardIdentity();

    expect(identity).toMatchObject({
      repoRoot: process.cwd(),
      mode: expect.stringMatching(/^(primary|peer)$/),
    });
    expect(identity.pid).toBe(process.pid);
  });

  it('returns 503 when the on-disk server entrypoint changed after this process started', async () => {
    const processStartedAtMs = 1_000;
    const health = await buildDashboardHealthResponse({
      processStartedAtMs,
      serverPath: '/deploy/generation-a/dist/dashboard/server.js',
      statEntrypoint: async () => ({ mtimeMs: processStartedAtMs + 1 }),
    });

    expect(health.httpStatus).toBe(503);
    expect(health.body).toMatchObject({
      status: 'incoherent',
      deploymentCoherent: false,
      serverPath: '/deploy/generation-a/dist/dashboard/server.js',
      processStartedAtMs,
      serverMtimeMs: processStartedAtMs + 1,
    });
  });

  it('reports healthy when the entrypoint still matches the process generation', async () => {
    const health = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000,
      serverPath: '/deploy/generation-b/dist/dashboard/server.js',
      statEntrypoint: async () => ({ mtimeMs: 999 }),
    });

    expect(health.httpStatus).toBe(200);
    expect(health.body).toMatchObject({
      status: 'ok',
      deploymentCoherent: true,
    });
  });

  it('reports the boot gates this process resolved, even when incoherent (PAN-3899)', async () => {
    const bootGates = {
      deacon: { enabled: false, source: 'flag' as const },
      resume: { enabled: false, source: 'flag' as const },
    };
    const healthy = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000,
      serverPath: '/deploy/generation-b/dist/dashboard/server.js',
      statEntrypoint: async () => ({ mtimeMs: 999 }),
      bootGates,
    });
    const incoherent = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000,
      serverPath: '/deploy/generation-b/dist/dashboard/server.js',
      statEntrypoint: async () => ({ mtimeMs: 1_001 }),
      bootGates,
    });

    expect(healthy.body.bootGates).toEqual(bootGates);
    expect(incoherent.body.bootGates).toEqual(bootGates);
  });

  it('reports the server version in the ok answer and in both incoherent answers (PAN-7119)', async () => {
    const readVersion = async () => '9.8.7';
    const serverPath = '/deploy/copy/dist/dashboard/server.js';
    const ok = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000, serverPath, statEntrypoint: async () => ({ mtimeMs: 999 }), readVersion,
    });
    const changed = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000, serverPath, statEntrypoint: async () => ({ mtimeMs: 1_001 }), readVersion,
    });
    const unreadable = await buildDashboardHealthResponse({
      processStartedAtMs: 1_000,
      serverPath,
      statEntrypoint: async () => { throw new Error('ENOENT'); },
      readVersion,
    });

    expect(ok).toMatchObject({ httpStatus: 200, body: { status: 'ok', version: '9.8.7' } });
    expect(changed).toMatchObject({ httpStatus: 503, body: { status: 'incoherent', version: '9.8.7' } });
    expect(unreadable).toMatchObject({ httpStatus: 503, body: { status: 'incoherent', version: '9.8.7' } });
  });
});
