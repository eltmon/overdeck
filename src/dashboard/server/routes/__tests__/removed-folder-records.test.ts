/** PAN-7991: the verification of an issue is still answered once its work folder is gone. Real files in a temp home. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'app', projectName: 'app', projectPath: project.path }),
}));

import { keepFolderRecords } from '../../../../lib/workspaces/kept-records.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { LinearClient } from '../../services/linear-client.js';
import { issuesRouteLayer } from '../issues.js';

const services = Layer.mergeAll(
  Layer.succeed(EventStoreService, { streamEvents: Stream.empty } as never),
  Layer.succeed(IssueLifecycle, {} as never),
  Layer.succeed(LinearClient, {} as never),
);

async function readVerification(): Promise<unknown> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost:3011/api/issues/PAN-1/verification'));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))
      .pipe(Effect.provide(services)),
  ) as Effect.Effect<{ body: { body: Uint8Array } }, never, never>);
  return JSON.parse(new TextDecoder().decode(response.body.body));
}

beforeEach(() => {
  project.path = mkdtempSync(join(tmpdir(), 'pan-7991-route-'));
  vi.stubEnv('OVERDECK_HOME', join(project.path, 'home'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(project.path, { recursive: true, force: true });
});

it('GET /api/issues/:id/verification gives the same answer before and after the removal', async () => {
  const folder = join(project.path, 'workspaces', 'feature-pan-1');
  mkdirSync(join(folder, '.overdeck'), { recursive: true });
  const artifact = { issueId: 'PAN-1', ranAt: '2026-12-01T10:00:00.000Z', outcome: 'passed', gates: [] };
  writeFileSync(join(folder, '.overdeck', 'verification-latest.json'), JSON.stringify(artifact));
  const before = await readVerification();
  expect(before).toEqual({ issueId: 'PAN-1', artifact });

  await keepFolderRecords('PAN-1', folder);
  rmSync(folder, { recursive: true });
  expect(await readVerification()).toEqual(before);
});
