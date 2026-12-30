/**
 * PAN-8059: the setup gaps from the create route to projects.yaml, with the real
 * create core, a real repository and the test's own Overdeck home.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';

vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', () => ({
  rejectUnsafeDashboardMutationRequest: () => null,
  rejectUnauthorizedDashboardRequest: () => null,
}));

import { projectCreateJobRoutesLayer } from '../../../../src/dashboard/server/routes/project-create-routes.js';
import { PROJECTS_CONFIG_FILE } from '../../../../src/lib/projects.js';

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(projectCreateJobRoutesLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const bytes = (response.body as { body?: Uint8Array }).body;
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> };
}

it('a repository with only a test script gets its sentences, and finish-setup writes the check the server read', async () => {
  const repo = join(homedir(), `setup-gaps-route-${process.pid}`);
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));

  const created = await post('/api/projects', { mode: 'existing', path: repo, name: 'Gaps' });
  expect(created.status).toBe(200);
  expect(created.body['setupGaps']).toEqual({
    tracker: expect.stringContaining('names no issue tracker'),
    gates: {
      message: expect.stringContaining('package.json has no typecheck or lint script'),
      fitting: [{ name: 'test', command: 'npm run test' }],
    },
  });

  const key = String(created.body['key']);
  const gates = () => (parse(readFileSync(PROJECTS_CONFIG_FILE, 'utf8')) as {
    projects: Record<string, { quality_gates?: unknown }>;
  }).projects[key]?.quality_gates;

  await post(`/api/projects/${key}/finish-setup`, { expectedPath: repo });
  expect(gates()).toBeUndefined();

  const finished = await post(`/api/projects/${key}/finish-setup`, {
    expectedPath: repo,
    scriptGates: true,
    quality_gates: { test: { command: 'from the browser' } },
  });
  expect(finished).toMatchObject({ status: 200, body: { scriptGates: 'written' } });
  expect(gates()).toEqual({ test: { command: 'npm run test' } });
});
