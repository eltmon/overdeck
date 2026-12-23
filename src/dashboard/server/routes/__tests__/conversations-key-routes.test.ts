/**
 * PAN-6948: POST /api/conversations/:name/message 404s on a numeric
 * conversation id that read_conversation accepts, because the route passed
 * the raw path segment to a name-only lookup. The route must resolve a
 * numeric id (or a `conv-` session id) to the stored name before dispatch,
 * the same way the fences judge the conversation.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

const { handleMessageMock, resurfaceMock, stopMock, abortMock, planActionMock } = vi.hoisted(() => ({
  handleMessageMock: vi.fn(),
  resurfaceMock: vi.fn(),
  stopMock: vi.fn(),
  abortMock: vi.fn(),
  planActionMock: vi.fn(),
}));

vi.mock('../../../../lib/overdeck/conversation-message.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-message.js')>()),
  handleConversationMessage: handleMessageMock,
}));

vi.mock('../../services/conversation-idle-resurface.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/conversation-idle-resurface.js')>()),
  resurfaceIdleSettleAfterMessage: resurfaceMock,
}));

vi.mock('../../../../lib/overdeck/conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-runtime.js')>()),
  handleConversationStop: stopMock,
}));

vi.mock('../../../../lib/overdeck/conversation-delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-delivery.js')>()),
  handleConversationAbort: abortMock,
  handleConversationPlanAction: planActionMock,
}));

const { jsonResponse } = await import('../../http-helpers.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { _resetTrustedOriginsForTests } = await import('../origin-validation.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { conversationsRouteLayer } = await import('../conversations.js');

const ORIGIN = { origin: 'http://localhost:3011' };
const NAME = '20261223-key1';
const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_TRUSTED_ORIGINS'] as const;
let savedEnv: Record<string, string | undefined>;
let home: string;

async function postMessage(key: string, body: Record<string, unknown>) {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3011/api/conversations/${encodeURIComponent(key)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...ORIGIN },
    body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function postControl(path: 'stop' | 'abort' | 'plan-action', key: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3011/api/conversations/${encodeURIComponent(key)}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...ORIGIN },
    body: '{}',
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  home = await mkdtemp(join(tmpdir(), 'pan-6948-message-'));
  process.env.OVERDECK_HOME = home;
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  closeOverdeckDatabase();
  createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, harness: 'claude-code' });
  handleMessageMock.mockReset();
  handleMessageMock.mockImplementation(async (name: string) => jsonResponse({ name, delivered: true }));
  resurfaceMock.mockReset();
  resurfaceMock.mockImplementation(() => []);
  stopMock.mockReset();
  stopMock.mockImplementation(async (name: string) => jsonResponse({ name, stopped: true }));
  abortMock.mockReset();
  abortMock.mockImplementation(async (name: string) => jsonResponse({ name, aborted: true }));
  planActionMock.mockReset();
  planActionMock.mockImplementation(async (name: string) => jsonResponse({ name, planned: true }));
});

afterEach(async () => {
  closeOverdeckDatabase();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  await rm(home, { recursive: true, force: true });
});

describe('POST /api/conversations/:name/message resolves a numeric id (PAN-6948)', () => {
  it('ac1: resolves the numeric conversation id to the stored name for the handler and the resurface call', async () => {
    const id = getConversationByName(NAME)?.id;
    expect(typeof id).toBe('number');
    const answer = await postMessage(String(id), { message: 'hi' });
    expect(answer.status).toBe(200);
    expect(handleMessageMock).toHaveBeenCalledTimes(1);
    expect(handleMessageMock.mock.calls[0]?.[0]).toBe(NAME);
    expect(resurfaceMock).toHaveBeenCalledTimes(1);
    expect(resurfaceMock.mock.calls[0]?.[0]).toBe(NAME);
  });

  it('ac2: a key equal to another conversation\'s numeric id resolves to that conversation\'s own name, not the id owner\'s', async () => {
    const idOwner = getConversationByName(NAME)?.id;
    expect(typeof idOwner).toBe('number');
    const collidingName = String(idOwner);
    createConversation({ name: collidingName, tmuxSession: `conv-${collidingName}`, cwd: home, harness: 'claude-code' });

    const answer = await postMessage(collidingName, { message: 'hi' });
    expect(answer.status).toBe(200);
    expect(handleMessageMock).toHaveBeenCalledTimes(1);
    expect(handleMessageMock.mock.calls[0]?.[0]).toBe(collidingName);
  });

  it('ac3: the same clientMessageId posted by numeric id and by stored name coalesces into one handler call', async () => {
    const id = getConversationByName(NAME)?.id;
    const clientMessageId = 'pan-6948-dup-1';
    let resolveHandler: (() => void) | null = null;
    handleMessageMock.mockImplementation(async (name: string) => {
      await new Promise<void>((resolve) => { resolveHandler = resolve; });
      return jsonResponse({ name, delivered: true });
    });

    const byId = postMessage(String(id), { message: 'dup', clientMessageId });
    // Wait on the condition itself, not an event-loop turn count: the first POST must
    // have reserved the receipt (by actually calling the handler) before the second arrives.
    await eventually(() => expect(handleMessageMock).toHaveBeenCalled());
    const byName = postMessage(NAME, { message: 'dup', clientMessageId });
    resolveHandler?.();

    const [answerById, answerByName] = await Promise.all([byId, byName]);
    expect(answerById.status).toBe(200);
    expect(answerByName.status).toBe(200);
    expect(handleMessageMock).toHaveBeenCalledTimes(1);
  });

  it('ac4: an id with no conversation returns 404 with Conversation not found', async () => {
    const actual = await vi.importActual<typeof import('../../../../lib/overdeck/conversation-message.js')>('../../../../lib/overdeck/conversation-message.js');
    handleMessageMock.mockImplementation(actual.handleConversationMessage);

    const answer = await postMessage('999999', { message: 'hi' });
    expect(answer).toMatchObject({ status: 404, json: { error: 'Conversation not found' } });
    expect(handleMessageMock).toHaveBeenCalledTimes(1);
    expect(handleMessageMock.mock.calls[0]?.[0]).toBe('999999');
  });
});

describe('POST /api/conversations/:name/stop|abort|plan-action resolve a numeric id (PAN-6948)', () => {
  const routes: Array<{ path: 'stop' | 'abort' | 'plan-action'; mock: typeof stopMock }> = [
    { path: 'stop', mock: stopMock },
    { path: 'abort', mock: abortMock },
    { path: 'plan-action', mock: planActionMock },
  ];

  it.each(routes)('control-routes-by-id.ac1: resolves the numeric id to the stored name for POST /$path', async ({ path, mock }) => {
    const id = getConversationByName(NAME)?.id;
    expect(typeof id).toBe('number');
    const answer = await postControl(path, String(id));
    expect(answer.status).toBe(200);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0]?.[0]).toBe(NAME);
  });

  it.each(routes)('control-routes-by-id.ac2: leaves the stored name unchanged for POST /$path', async ({ path, mock }) => {
    const answer = await postControl(path, NAME);
    expect(answer.status).toBe(200);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0]?.[0]).toBe(NAME);
  });
});
