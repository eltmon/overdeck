/**
 * PAN-6965: GET /api/backlog/issue-state reports membership in the project's
 * active order book, read with the real reader from a real `.pan/orders`.
 * `backlog-issue-state.test.ts` mocks that reader, so it cannot see the path.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ root: '' }));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
    findProjectByPath: () => null,
    resolveProjectFromIssue: () => E.succeed({ projectKey: 'svc', projectName: 'Service', projectPath: mocks.root }),
  };
});

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';

beforeEach(() => {
  mocks.root = mkdtempSync(join(tmpdir(), 'pan-6965-route-'));
});

afterEach(() => {
  rmSync(mocks.root, { recursive: true, force: true });
});

async function activeBookMember(issueId: string): Promise<unknown> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/backlog/issue-state?issueId=${issueId}`));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(backlogRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  expect(response.status).toBe(200);
  const body = response.body as { body?: Uint8Array } | null;
  return (JSON.parse(new TextDecoder().decode(body!.body)) as Record<string, unknown>)['activeBookMember'];
}

it('reports membership in the active book only', async () => {
  const at = '2026-12-20T12:00:00.000Z';
  const book = (id: string, status: string, issue: string) => ({
    id, name: id, status, settings: { laneAConcurrency: 1, posture: 'open' }, createdAt: at, updatedAt: at,
    items: [{ issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' }],
  });
  const books = [book('2026-12-20-draft', 'draft', 'SVC-2'), book('2026-12-20-live', 'running', 'SVC-1')];
  const dir = join(mocks.root, '.pan', 'orders');
  mkdirSync(dir, { recursive: true });
  for (const entry of books) writeFileSync(join(dir, `${entry.id}.json`), JSON.stringify(entry));
  writeFileSync(join(dir, 'index.json'), JSON.stringify(books.map(({ id, name, status }) => ({ id, name, status, updatedAt: at }))));

  expect(await activeBookMember('SVC-1')).toBe(true);
  expect(await activeBookMember('SVC-2')).toBe(false);
});
