/**
 * PAN-7119 WI-8: while the dashboard's files are replaced under it, a failed
 * /api request answers the typed files-changed error instead of a bare 500;
 * a coherent server and every non-500 answer pass through unchanged.
 */

import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dashboardFilesChangedMessage } from '../../../lib/deploy/deployment-coherence.js';
import { makeDeploymentCoherenceLayer } from '../deployment-coherence-layer.js';
import { jsonResponse } from '../http-helpers.js';

const missingChunk = () => Object.assign(
  new Error("Cannot find module '/srv/overdeck/dist/dashboard/session-fork-C1k1Tlfq.js' imported from /srv/overdeck/dist/dashboard/server.js"),
  { code: 'ERR_MODULE_NOT_FOUND' },
);

const routes = Layer.mergeAll(
  HttpRouter.add('POST', '/api/caught', Effect.succeed(jsonResponse({ error: 'Internal server error' }, { status: 500 }))),
  HttpRouter.add('POST', '/api/rejects', Effect.promise(() => Promise.reject(missingChunk()))),
  HttpRouter.add('POST', '/api/long', Effect.succeed(jsonResponse({ error: 'x'.repeat(800) }, { status: 500 }))),
  HttpRouter.add('GET', '/api/conflict', Effect.succeed(jsonResponse({ error: 'already running' }, { status: 409 }))),
  HttpRouter.add('GET', '/api/missing', Effect.succeed(jsonResponse({ error: 'no such conversation' }, { status: 404 }))),
  HttpRouter.add('GET', '/api/restarting', Effect.succeed(jsonResponse({ error: 'restarting' }, { status: 503 }))),
  HttpRouter.add('GET', '/api/health', Effect.succeed(jsonResponse({ status: 'incoherent', deploymentCoherent: false }, { status: 503 }))),
  HttpRouter.add('GET', '/page', Effect.succeed(jsonResponse({ error: 'page failed' }, { status: 500 }))),
);

const handlers: Array<{ dispose: () => Promise<void> }> = [];

function server(coherent: boolean | null) {
  const app = coherent === null
    ? routes
    : Layer.mergeAll(makeDeploymentCoherenceLayer(async () => ({ body: { deploymentCoherent: coherent } })), routes);
  const web = HttpRouter.toWebHandler(app, { disableLogger: true });
  handlers.push(web);
  return async (method: string, path: string) => {
    const response = await web.handler(new Request(`http://dashboard.test${path}`, { method }));
    return { status: response.status, body: await response.text() };
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  for (const web of handlers.splice(0)) await web.dispose();
  vi.restoreAllMocks();
});

describe('deployment coherence middleware', () => {
  it('turns a caught 500 and a rejected import into the typed error while incoherent', async () => {
    const send = server(false);

    const caught = await send('POST', '/api/caught');
    const rejected = await send('POST', '/api/rejects');

    expect(caught.status).toBe(500);
    expect(JSON.parse(caught.body)).toEqual({
      error: dashboardFilesChangedMessage(),
      code: 'dashboard-files-changed',
      detail: 'Internal server error',
    });
    expect(rejected.status).toBe(500);
    expect(JSON.parse(rejected.body)).toEqual({
      error: dashboardFilesChangedMessage(),
      code: 'dashboard-files-changed',
      detail: missingChunk().message,
    });
  });

  it('leaves a coherent server\'s answers exactly as they are', async () => {
    const plain = server(null);
    const coherent = server(true);

    for (const [method, path] of [['POST', '/api/caught'], ['POST', '/api/rejects']] as const) {
      expect(await coherent(method, path)).toEqual(await plain(method, path));
    }
    expect((await plain('POST', '/api/rejects')).body).not.toContain('dashboard-files-changed');
  });

  it.each([
    ['GET', '/api/missing'],
    ['GET', '/api/conflict'],
    ['GET', '/api/restarting'],
    ['GET', '/api/health'],
    ['GET', '/api/no-such-route'],
    ['GET', '/page'],
  ])('keeps %s %s unchanged while incoherent', async (method, path) => {
    expect(await server(false)(method, path)).toEqual(await server(null)(method, path));
  });

  it('cuts the detail to its first 500 characters', async () => {
    const answer = await server(false)('POST', '/api/long');

    expect(JSON.parse(answer.body).detail).toBe('x'.repeat(500));
  });
});
