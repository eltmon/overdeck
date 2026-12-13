/**
 * PAN-6485 WI-2: `GET /api/issues` sends a 512-character description prefix
 * per row unless the caller passes `?includeDescriptions=1`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

const { issueDataServiceMock } = vi.hoisted(() => ({
  issueDataServiceMock: {
    getIssues: vi.fn(),
    resetPollCadence: vi.fn(),
  },
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    loadProjectsConfigSync: () => ({ projects: {} }),
    resolveProjectFromIssueSync: () => null,
  };
});

vi.mock('../../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => issueDataServiceMock,
}));

import { issuesRouteLayer } from '../issues.js';
import { EventStoreService } from '../../services/domain-services.js';

const eventStoreLayer = Layer.succeed(EventStoreService, {
  append: () => Effect.succeed(0),
  appendAsync: () => Effect.succeed(0),
  readFrom: () => Effect.succeed([]),
  queryByType: () => Effect.succeed([]),
  getLatestSequence: Effect.succeed(0),
  streamEvents: Stream.empty,
} as never);

async function getIssues(query = ''): Promise<{ status: number; body: Array<Record<string, unknown>> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/issues${query}`, { method: 'GET' }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(eventStoreLayer)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '[]';
  return { status: response.status, body: JSON.parse(text) };
}

const LONG = 'a'.repeat(2000);
const SHORT = 'b'.repeat(100);

describe('GET /api/issues description projection (PAN-6485)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    issueDataServiceMock.getIssues.mockReturnValue([
      { identifier: 'PAN-1', title: 'Long', labels: [], description: LONG },
      { identifier: 'PAN-2', title: 'Short', labels: [], description: SHORT },
    ]);
  });

  it('GET /api/issues truncates descriptions over 512 chars and sets descriptionTruncated: true', async () => {
    const { status, body } = await getIssues();

    expect(status).toBe(200);
    expect(body).toHaveLength(2);
    expect(body[0].description).toBe(LONG.slice(0, 512));
    expect(body[0].descriptionTruncated).toBe(true);
    expect(body[1].description).toBe(SHORT);
    expect('descriptionTruncated' in body[1]).toBe(false);
  });

  it('GET /api/issues?includeDescriptions=1 returns full untruncated descriptions without descriptionTruncated', async () => {
    const { status, body } = await getIssues('?includeDescriptions=1');

    expect(status).toBe(200);
    expect(body[0].description).toBe(LONG);
    expect('descriptionTruncated' in body[0]).toBe(false);
    expect(body[1].description).toBe(SHORT);
    expect('descriptionTruncated' in body[1]).toBe(false);
  });
});
