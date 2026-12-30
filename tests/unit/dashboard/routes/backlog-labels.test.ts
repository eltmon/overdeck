/** PAN-7962, PAN-8032: `POST /api/backlog/sequence/labels` says what it did, and the next read knows it. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ unparkIssue: vi.fn(), park: vi.fn(), ready: vi.fn(), release: vi.fn(), patchIssue: vi.fn() }));
vi.mock('../../../../src/lib/backlog/parked-list-remove.js', () => ({ unparkIssue: mocks.unparkIssue }));
vi.mock('../../../../src/lib/backlog/label-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/backlog/label-ops.js')>()),
  applyIssueParkedLabel: mocks.park, applyIssueReadyLabel: mocks.ready, applyIssueReleasedLabel: mocks.release,
}));
vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/routes/dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({
    getIssues: () => [{ identifier: 'PAN-1', labels: ['parked', { name: 'bug' }] }],
    getTrackerIssue: (id: string) => (id.toUpperCase() === 'PAN-1' ? { open: true, labels: ['parked', 'bug'] } : null),
    patchIssue: mocks.patchIssue,
  }),
}));

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';

async function post(body: unknown): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/backlog/sequence/labels', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(backlogRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const write of [mocks.park, mocks.ready, mocks.release]) write.mockResolvedValue(null);
});

it('passes the labels of the issue on, and answers ok', async () => {
  mocks.unparkIssue.mockResolvedValue({ unparked: true, note: null });
  expect(await post({ issueId: 'pan-1', parked: false })).toEqual({ status: 200, body: { status: 'ok', issueId: 'pan-1' } });
  expect(mocks.unparkIssue).toHaveBeenCalledWith('pan-1', ['parked', 'bug']);
  expect(mocks.patchIssue).toHaveBeenCalledExactlyOnceWith('pan-1', { labels: ['bug'] });
});

it('answers with the note of a change that is not committed', async () => {
  mocks.unparkIssue.mockResolvedValue({ unparked: true, note: 'not committed' });
  expect((await post({ issueId: 'PAN-1', parked: false })).body).toMatchObject({ status: 'ok', note: 'not committed' });
});

it('answers 409 with the reason, and changes no other label', async () => {
  mocks.unparkIssue.mockResolvedValue({ unparked: false, reason: 'PAN-1 stays parked: why' });
  expect(await post({ issueId: 'PAN-1', parked: false, ready: true })).toEqual({ status: 409, body: { error: 'PAN-1 stays parked: why' } });
  expect(mocks.ready).not.toHaveBeenCalled();
  expect(mocks.patchIssue).not.toHaveBeenCalled();
});

it('Park sets the label, as before', async () => {
  expect((await post({ issueId: 'PAN-1', parked: true })).status).toBe(200);
  expect(mocks.park).toHaveBeenCalledWith('PAN-1');
  expect(mocks.unparkIssue).not.toHaveBeenCalled();
});

it('keeps the labels it wrote, so the next read does not wait for the tracker', async () => {
  expect((await post({ issueId: 'PAN-1', ready: true, released: true })).status).toBe(200);
  expect(mocks.patchIssue).toHaveBeenCalledExactlyOnceWith('PAN-1', { labels: ['parked', 'bug', 'ready', 'released'] });
  // An issue that the server does not hold would make it read a whole tracker.
  await post({ issueId: 'PAN-9', ready: true });
  expect(mocks.patchIssue).toHaveBeenCalledOnce();
});

it('answers 409 when a label was refused, and keeps only the one it wrote', async () => {
  mocks.release.mockResolvedValue('the label "released" could not be added: no network');
  expect(await post({ issueId: 'PAN-1', ready: true, released: true })).toEqual({
    status: 409, body: { error: 'PAN-1 was not changed as asked: the label "released" could not be added: no network' },
  });
  expect(mocks.patchIssue).toHaveBeenCalledExactlyOnceWith('PAN-1', { labels: ['parked', 'bug', 'ready'] });
});
