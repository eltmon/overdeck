/**
 * PAN-6434 WI-7c (rule R3, D11): a linked machine's forwarded switch-model or resume request
 * is refused with 409 when it would run Antigravity on this machine's Google sign-in. Local
 * requests never consult the guard.
 */
import { createServer } from 'node:http';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  credentialKind: 'machine' as 'machine' | 'root-session',
  linkedConversationRefusal: vi.fn(async (): Promise<string | null> => null),
  handleConversationResume: vi.fn(),
  handleConversationSwitchModel: vi.fn(),
}));

vi.mock('../routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/dashboard-auth.js')>()),
  resolveRequestCredential: () => (mocks.credentialKind === 'machine'
    ? { kind: 'machine', tokenId: 't', environmentId: 'env-laptop', scopes: ['operate'], actor: 'operator', access: 'operator' }
    : { kind: 'root-session' }),
}));

vi.mock('../../../lib/antigravity-link-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/antigravity-link-guard.js')>()),
  linkedConversationRefusal: mocks.linkedConversationRefusal,
}));

vi.mock('../../../lib/overdeck/conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/conversation-runtime.js')>()),
  handleConversationResume: mocks.handleConversationResume,
  handleConversationSwitchModel: mocks.handleConversationSwitchModel,
}));

import { jsonResponse } from '../http-helpers.js';
import { conversationsRouteLayer } from '../routes/conversations.js';

let scope: Scope.Closeable;
let port: number;

beforeEach(async () => {
  mocks.credentialKind = 'machine';
  mocks.linkedConversationRefusal.mockReset();
  mocks.linkedConversationRefusal.mockResolvedValue(null);
  mocks.handleConversationResume.mockReset();
  mocks.handleConversationResume.mockResolvedValue(jsonResponse({ ok: true }));
  mocks.handleConversationSwitchModel.mockReset();
  mocks.handleConversationSwitchModel.mockResolvedValue(jsonResponse({ ok: true }));
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(conversationsRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  port = address.port;
});

afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
});

// A bearer access token passes the origin checks without an Origin header (PAN-2351 FR-9).
const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer odk_test' },
  body: JSON.stringify(body),
});

describe('linked-machine switch-model and resume (PAN-6434 R3)', () => {
  it('refuses switch-model from a machine credential with 409 and never switches', async () => {
    mocks.linkedConversationRefusal.mockResolvedValue('refused: sign-in is local only');
    const response = await post('/api/conversations/conv-a/switch-model', { model: 'gemini-4-neon', harness: 'antigravity' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'refused: sign-in is local only', code: 'antigravity-sign-in-local-only' });
    expect(mocks.linkedConversationRefusal).toHaveBeenCalledWith('conv-a', { model: 'gemini-4-neon', harness: 'antigravity' }, 'switch-model');
    expect(mocks.handleConversationSwitchModel).not.toHaveBeenCalled();
  });

  it('refuses resume from a machine credential with 409 and never resumes', async () => {
    mocks.linkedConversationRefusal.mockResolvedValue('refused: sign-in is local only');
    const response = await post('/api/conversations/conv-a/resume', {});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'antigravity-sign-in-local-only' });
    expect(mocks.linkedConversationRefusal).toHaveBeenCalledWith('conv-a', {}, 'resume');
    expect(mocks.handleConversationResume).not.toHaveBeenCalled();
  });

  it('lets a machine request through when the guard allows', async () => {
    const response = await post('/api/conversations/conv-a/switch-model', { model: 'claude-opus-5-5' });
    expect(response.status).toBe(200);
    expect(mocks.handleConversationSwitchModel).toHaveBeenCalledTimes(1);
  });

  it('never consults the guard for a local request', async () => {
    mocks.credentialKind = 'root-session';
    mocks.linkedConversationRefusal.mockResolvedValue('would refuse');
    expect((await post('/api/conversations/conv-a/switch-model', { model: 'gemini-4-neon' })).status).toBe(200);
    expect((await post('/api/conversations/conv-a/resume', {})).status).toBe(200);
    expect(mocks.linkedConversationRefusal).not.toHaveBeenCalled();
    expect(mocks.handleConversationSwitchModel).toHaveBeenCalledTimes(1);
    expect(mocks.handleConversationResume).toHaveBeenCalledTimes(1);
  });
});
