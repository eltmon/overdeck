/**
 * PAN-5838 WI-8: POST /api/machines/sprites — channel refusal, strict bodies,
 * the SpriteMachineError statuses and a successful add. The service, auth and
 * channel checks are mocked.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addSpriteMachine: vi.fn(),
  channelOfRequest: vi.fn(),
  emitActivityEntry: vi.fn(),
}));

vi.mock('../../services/sprite-machine-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sprite-machine-service.js')>()),
  addSpriteMachine: mocks.addSpriteMachine,
}));
vi.mock('../../channel-peer.js', () => ({ channelOfRequest: mocks.channelOfRequest }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: mocks.emitActivityEntry }));

const { SpriteMachineError } = await import('../../../../lib/anywhere/sprites/provision.js');
const { FlyMachineError } = await import('../../../../lib/anywhere/fly/provision.js');
const { machinesSpritesRouteLayer } = await import('../machines-sprites.js');

const ENV = '7a1b2c3d-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const RECORD = {
  id: 'rec-1', linkId: 'link-1', environmentId: ENV, spriteName: 'overdeck-sprite-1a2b3c4d', spriteId: 'sprite-5ee4925a',
  org: 'eltmon-eltmon', url: 'https://overdeck-sprite-1a2b3c4d-bo7au.sprites.app', label: 'sprite-1a2b3c4d', projectKey: 'overdeck',
  createdAt: '2026-12-03T00:00:00.000Z',
};

async function call(body?: unknown): Promise<{ status: number; body: any }> {
  const req = HttpServerRequest.fromWeb(
    new Request('http://localhost/api/machines/sprites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(machinesSpritesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.channelOfRequest.mockReturnValue(null);
});

describe('POST /api/machines/sprites (PAN-5838 WI-8)', () => {
  it('answers 201 with link and record and logs the activity', async () => {
    const link = { id: 'link-1', environmentId: ENV, label: 'sprite-1a2b3c4d' };
    mocks.addSpriteMachine.mockResolvedValue({ link, record: RECORD });

    const { status, body } = await call({ projectKey: ' overdeck ', model: 'claude-sonnet-5-5' });

    expect(status).toBe(201);
    expect(body).toEqual({ link, record: RECORD });
    expect(mocks.addSpriteMachine).toHaveBeenCalledWith({ projectKey: 'overdeck', model: 'claude-sonnet-5-5' }, { notifyLinksChanged: expect.any(Function) });
    expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({ message: `Added Sprite "sprite-1a2b3c4d" (${RECORD.url})` }));
  });

  it('carries the conversation when one was started', async () => {
    const conversation = { environmentId: ENV, name: 'conv-1', path: `/conv/@${ENV}/conv-1`, tmuxSession: 'conv-conv-1' };
    mocks.addSpriteMachine.mockResolvedValue({ link: { id: 'link-1', environmentId: ENV }, record: RECORD, conversation });
    const { status, body } = await call({ projectKey: 'overdeck', message: 'hello' });
    expect(status).toBe(201);
    expect(body.conversation).toEqual(conversation);
  });

  it('refuses a request that arrives through a secure channel', async () => {
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    const { status, body } = await call({ projectKey: 'overdeck' });
    expect(status).toBe(403);
    expect(body.error).toBe('a linked machine cannot start Sprites here');
    expect(mocks.addSpriteMachine).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad body', async () => {
    expect((await call({ projectKey: 42 })).status).toBe(400);
    expect((await call({ message: 'x'.repeat(50_001), projectKey: 'overdeck' })).status).toBe(400);
    expect((await call({ harness: '  ' })).status).toBe(400);
    expect((await call('not json')).status).toBe(400);
    expect((await call([])).status).toBe(400);
    expect(mocks.addSpriteMachine).not.toHaveBeenCalled();
  });

  it.each([
    ['node-too-old', 409],
    ['no-sprite-token', 424],
    ['sprite-token-rejected', 424],
    ['packages-failed', 502],
    ['harness-unsupported', 400],
    ['cap-reached', 409],
  ] as const)('maps SpriteMachineError %s to %i', async (code, status) => {
    mocks.addSpriteMachine.mockRejectedValue(new SpriteMachineError(code, `failed: ${code}`));
    const response = await call({});
    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ error: code, message: `failed: ${code}` });
  });

  it('maps a project clone failure (FlyMachineError project-failed) to 502', async () => {
    mocks.addSpriteMachine.mockRejectedValue(new FlyMachineError('project-failed', 'clone exited 128'));
    const response = await call({ projectKey: 'overdeck' });
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ error: 'project-failed' });
  });
});
