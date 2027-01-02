/** PAN-7962, PAN-8032: `POST /api/backlog/sequence/labels` says what it did, and the next read knows it. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ unparkIssue: vi.fn(), park: vi.fn(), ready: vi.fn(), release: vi.fn(), objection: vi.fn(), patchIssue: vi.fn(), refresh: vi.fn() }));
vi.mock('../../../../src/lib/backlog/parked-list-remove.js', () => ({ unparkIssue: mocks.unparkIssue }));
vi.mock('../../../../src/lib/backlog/parked-list-add.js', () => ({ parkIssue: mocks.park }));
vi.mock('../../../../src/lib/backlog/label-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/backlog/label-ops.js')>()),
  applyIssueReadyLabel: mocks.ready, applyIssueReleasedLabel: mocks.release, removeIssueObjectionLabel: mocks.objection,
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
    scheduleDerivedStateRefreshForIssues: mocks.refresh,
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
  for (const write of [mocks.ready, mocks.release, mocks.objection]) write.mockResolvedValue(null);
  mocks.park.mockResolvedValue({ parked: true, label: true, note: null });
});

it('passes the labels of the issue on, and answers ok', async () => {
  mocks.unparkIssue.mockResolvedValue({ unparked: true, note: null });
  expect(await post({ issueId: 'pan-1', parked: false })).toEqual({ status: 200, body: { status: 'ok', issueId: 'pan-1' } });
  expect(mocks.unparkIssue).toHaveBeenCalledWith('pan-1', ['parked', 'bug'], { kind: 'person' });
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

it('Park sets the label, and keeps it for the next read', async () => {
  expect(await post({ issueId: 'PAN-1', parked: true })).toEqual({ status: 200, body: { status: 'ok', issueId: 'PAN-1' } });
  expect(mocks.park).toHaveBeenCalledWith('PAN-1', { by: { kind: 'person' }, reason: undefined, labels: ['parked', 'bug'] });
  expect(mocks.unparkIssue).not.toHaveBeenCalled();
  expect(mocks.patchIssue).toHaveBeenCalledExactlyOnceWith('PAN-1', { labels: ['bug', 'parked'] });
});

it('Park by a line answers its note, claims no label, and reads the state again', async () => {
  mocks.park.mockResolvedValue({ parked: true, label: false, note: 'A line parks it.' });
  expect(await post({ issueId: 'PAN-1', parked: true })).toEqual({
    status: 200, body: { status: 'ok', issueId: 'PAN-1', note: 'A line parks it.' },
  });
  expect(mocks.patchIssue).not.toHaveBeenCalled();
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith([{ identifier: 'PAN-1' }]);
});

it('a refused Park answers 409 with the reason, and writes no other label', async () => {
  mocks.park.mockResolvedValue({ parked: false, reason: 'PAN-1 is not parked: why' });
  expect(await post({ issueId: 'PAN-1', objection: false, parked: true })).toEqual({
    status: 409, body: { error: 'PAN-1 is not parked: why' },
  });
  expect(mocks.objection).not.toHaveBeenCalled();
  expect(mocks.patchIssue).not.toHaveBeenCalled();
});

it('says that the issue is parked when another label of the request was refused', async () => {
  mocks.park.mockResolvedValue({ parked: true, label: false, note: 'A line parks it.' });
  mocks.objection.mockResolvedValue('Overdeck cannot change labels in its tracker.');
  expect(await post({ issueId: 'MIN-9', objection: false, parked: true })).toEqual({
    status: 409, body: { error: 'MIN-9 is parked, but not everything was changed as asked: Overdeck cannot change labels in its tracker.' },
  });
});

it('answers Release in another tracker with the reason', async () => {
  mocks.release.mockResolvedValue('Overdeck cannot change labels in its tracker.');
  expect(await post({ issueId: 'MIN-9', released: true })).toEqual({
    status: 409, body: { error: 'MIN-9 was not changed as asked: Overdeck cannot change labels in its tracker.' },
  });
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

it('takes a request that names an agent for that agent, whatever credential it has (PAN-8472)', async () => {
  mocks.unparkIssue.mockResolvedValue({ unparked: false, reason: 'PAN-1 stays parked: a person parked it' });
  expect((await post({ issueId: 'PAN-1', parked: false, agentId: 'conv-flywheel' })).status).toBe(409);
  expect(mocks.unparkIssue).toHaveBeenCalledWith('PAN-1', ['parked', 'bug'], { kind: 'agent', name: 'conv-flywheel' });

  await post({ issueId: 'PAN-1', parked: true, reason: 'waits', agentId: 'conv-flywheel' });
  expect(mocks.park).toHaveBeenCalledWith('PAN-1', { by: { kind: 'agent', name: 'conv-flywheel' }, reason: 'waits', labels: ['parked', 'bug'] });
});
