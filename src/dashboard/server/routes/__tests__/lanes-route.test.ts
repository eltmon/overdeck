/**
 * PAN-4223 WI-5: the lanes routes are thin — origin check, body parse, the
 * lane core, the view reader. The core and views are mocked; the live
 * dashboard is never called.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const launchMock = vi.fn();
const listMock = vi.fn();
const invalidateMock = vi.fn();
const invalidateMergeMock = vi.fn();
const followMock = vi.fn();
const getByNameMock = vi.fn();
const reapMock = vi.fn();
const ARCHIVE_DEPS = { marker: 'archive-deps' };

vi.mock('../../../../lib/lanes/launch.js', () => ({ launchLane: (...args: unknown[]) => launchMock(...args) }));
vi.mock('../../../../lib/lanes/views.js', () => ({
  listLaneViews: (...args: unknown[]) => listMock(...args),
  invalidateLaneViews: () => invalidateMock(),
}));
// PAN-5805: only a remote launch drops the conversation list's remote-lane context.
vi.mock('../../services/remote-lane-follower.js', () => ({ followRemoteLane: (name: string) => followMock(name) }));
vi.mock('../../services/conversation-list-merged.js', () => ({ invalidateConversationMergeContext: () => invalidateMergeMock() }));
vi.mock('../../../../lib/lanes/reap.js', () => ({
  reapLane: (...args: unknown[]) => reapMock(...args),
  LaneReapError: class LaneReapError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
  },
}));
vi.mock('../conversations.js', () => ({ conversationArchiveDependencies: ARCHIVE_DEPS }));
vi.mock('../../../../lib/overdeck/conversations.js', () => ({
  LANE_ROLES: ['builder', 'critic', 'verifier', 'play', 'orchestrator'],
  getConversationByName: (...args: unknown[]) => getByNameMock(...args),
  getConversationByAgentId: (id: string) => (id === 'conv-flywheel' ? { name: id } : null),
}));

// PAN-6230 FR-3: GET /api/lanes/:name names the lane's project from this map.
vi.mock('../../../../lib/projects/display-name.js', () => ({
  projectNameForKey: async (key: string | null | undefined) => (key === 'od-registry' ? 'overdeck' : null),
}));

const { lanesRouteLayer } = await import('../lanes.js');
const { LaneLaunchError } = await import('../../../../lib/lanes/types.js');

async function call(method: string, path: string, init: { body?: unknown; origin?: string | null } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.origin !== null) headers.Origin = init.origin ?? 'http://localhost:3011';
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(lanesRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: text ? JSON.parse(text) : null };
}

const BODY = { parent: 'root-1', run: 'hotel', key: '663', role: 'builder', brief: '# brief' };

beforeEach(() => {
  launchMock.mockReset();
  listMock.mockReset();
  invalidateMock.mockReset();
  invalidateMergeMock.mockReset();
  followMock.mockReset();
  getByNameMock.mockReset();
  reapMock.mockReset();
});

describe('lanes routes (PAN-4223 WI-5)', () => {
  it('answers 403 on a bad Origin for every route', async () => {
    const evil = 'https://evil.example';
    expect((await call('POST', '/api/lanes', { body: BODY, origin: evil })).status).toBe(403);
    expect((await call('GET', '/api/lanes', { origin: evil })).status).toBe(403);
    expect((await call('GET', '/api/lanes/lane-1', { origin: evil })).status).toBe(403);
    expect((await call('POST', '/api/lanes/lane-1/reap', { body: {}, origin: evil })).status).toBe(403);
    expect(reapMock).not.toHaveBeenCalled();
    expect(launchMock).not.toHaveBeenCalled();
  });

  it('passes a 429 cpu-saturated refusal through and forwards force (PAN-4311)', async () => {
    launchMock.mockRejectedValueOnce(new LaneLaunchError(429, 'cpu-saturated: psi-some-avg60 55 is at or above 50'));
    expect(await call('POST', '/api/lanes', { body: BODY }))
      .toEqual({ status: 429, json: { error: 'cpu-saturated: psi-some-avg60 55 is at or above 50' } });

    launchMock.mockResolvedValueOnce({ conversation: { id: 9, name: 'lane-1' }, cwd: '/l', branch: null, iteration: 1, warnings: [] });
    expect((await call('POST', '/api/lanes', { body: { ...BODY, force: true } })).status).toBe(201);
    expect(launchMock).toHaveBeenLastCalledWith({ ...BODY, force: true }, { resolveMachine: expect.any(Function) });
  });

  it('passes a LaneLaunchError status and message through', async () => {
    launchMock.mockRejectedValue(new LaneLaunchError(409, 'lane hotel/663 builder is live as conversation #7'));
    const res = await call('POST', '/api/lanes', { body: BODY });
    expect(res).toEqual({ status: 409, json: { error: 'lane hotel/663 builder is live as conversation #7' } });
  });

  it('returns 201 with the launch result and drops the view memo', async () => {
    const result = { conversation: { id: 9, name: 'lane-1' }, cwd: '/home/u/lanes/hotel-663', branch: 'hotel/663', iteration: 1, warnings: [] };
    launchMock.mockResolvedValue(result);
    const res = await call('POST', '/api/lanes', { body: { ...BODY, replace: true } });
    expect(res).toEqual({ status: 201, json: result });
    expect(launchMock).toHaveBeenCalledWith({ ...BODY, replace: true }, { resolveMachine: expect.any(Function) });
    expect(invalidateMock).toHaveBeenCalledTimes(1);
    expect(invalidateMergeMock).not.toHaveBeenCalled();
  });

  it('drops the list lane context and follows the lane after a remote launch', async () => {
    const result = { conversation: { id: 9, name: 'lane-1' }, cwd: '/home/desk/lanes/hotel-663', branch: 'hotel/663', iteration: 1, warnings: [], machine: { environmentId: 'env-desk', label: 'desk' } };
    launchMock.mockResolvedValue(result);
    expect((await call('POST', '/api/lanes', { body: { ...BODY, machine: 'desk' } })).status).toBe(201);
    expect(invalidateMock).toHaveBeenCalledTimes(1);
    expect(invalidateMergeMock).toHaveBeenCalledTimes(1);
    expect(followMock).toHaveBeenCalledWith('lane-1');
  });

  it('rejects a body missing required fields or with wrong types', async () => {
    expect((await call('POST', '/api/lanes', { body: { ...BODY, brief: undefined } })).status).toBe(400);
    expect((await call('POST', '/api/lanes', { body: { ...BODY, reuse: 'yes' } })).status).toBe(400);
    // PAN-4311: force is a boolean like reuse and replace.
    expect(await call('POST', '/api/lanes', { body: { ...BODY, force: 'yes' } }))
      .toEqual({ status: 400, json: { error: 'force must be a boolean' } });
    expect(launchMock).not.toHaveBeenCalled();
  });

  it('lists lanes with the query filter as { generatedAt, lanes }', async () => {
    listMock.mockResolvedValue([{ name: 'lane-1' }]);
    const res = await call('GET', '/api/lanes?run=hotel&parent=conv-root-1&key=663');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ generatedAt: expect.any(String), lanes: [{ name: 'lane-1' }] });
    expect(listMock).toHaveBeenCalledWith({ run: 'hotel', parentName: 'root-1', key: '663' });
  });

  it('filters by the stored name of a parent that keeps the conv- prefix (PAN-6885)', async () => {
    listMock.mockResolvedValue([]);
    expect((await call('GET', '/api/lanes?parent=conv-flywheel')).status).toBe(200);
    expect(listMock).toHaveBeenCalledWith({ parentName: 'conv-flywheel' });
  });

  it('returns one lane by name, and 404 for a name that is not a lane', async () => {
    getByNameMock.mockImplementation((name: string) => (name === 'lane-1'
      ? { name, gauntletRun: 'hotel', laneKey: '663', laneRole: 'builder' }
      : { name, gauntletRun: null, laneKey: null, laneRole: null }));
    listMock.mockResolvedValue([{ name: 'lane-1', activity: 'idle' }]);
    expect(await call('GET', '/api/lanes/conv-lane-1')).toEqual({ status: 200, json: { name: 'lane-1', activity: 'idle', projectName: null } });
    expect(listMock).toHaveBeenCalledWith({ run: 'hotel', key: '663', role: 'builder' });
    expect((await call('GET', '/api/lanes/root-1')).status).toBe(404);
  });

  it('PAN-6230 FR-3: names the lane\'s project beside its projectKey, null when it has none', async () => {
    getByNameMock.mockReturnValue({ name: 'lane-1', gauntletRun: 'hotel', laneKey: '663', laneRole: 'builder' });
    listMock.mockResolvedValue([{ name: 'lane-1', projectKey: 'od-registry' }]);
    expect((await call('GET', '/api/lanes/lane-1')).json).toEqual({ name: 'lane-1', projectKey: 'od-registry', projectName: 'overdeck' });
    listMock.mockResolvedValue([{ name: 'lane-1', projectKey: null }]);
    expect((await call('GET', '/api/lanes/lane-1')).json).toEqual({ name: 'lane-1', projectKey: null, projectName: null });
  });

  it('reaps with park and keep passed through and the exported archive dependencies', async () => {
    reapMock.mockResolvedValue({ removed: true, archived: false, parkedPatch: null, warnings: [] });
    const res = await call('POST', '/api/lanes/lane-1/reap', { body: { keep: true } });
    expect(res).toEqual({ status: 200, json: { removed: true, archived: false, parkedPatch: null, warnings: [] } });
    expect(reapMock).toHaveBeenCalledWith('lane-1', { park: false, keep: true }, { archive: ARCHIVE_DEPS });
    expect(invalidateMock).toHaveBeenCalledTimes(1);
    expect(invalidateMergeMock).not.toHaveBeenCalled();
  });

  it('passes a reap refusal status through and rejects a non-boolean flag', async () => {
    const { LaneReapError } = await import('../../../../lib/lanes/reap.js');
    reapMock.mockRejectedValue(new LaneReapError(409, 'lane directory is dirty; pass --park'));
    expect(await call('POST', '/api/lanes/lane-1/reap', { body: {} })).toEqual({ status: 409, json: { error: 'lane directory is dirty; pass --park' } });
    expect((await call('POST', '/api/lanes/lane-1/reap', { body: { park: 'yes' } })).status).toBe(400);
  });
});
