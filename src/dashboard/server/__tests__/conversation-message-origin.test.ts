/**
 * PAN-7204: a message reaches a conversation over `/ws/rpc` or over the POST
 * route (PAN-7164). Both store the same sender, once. Only the terminal is faked.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const typed = vi.hoisted(() => vi.fn<(session: string, text: string) => void>());
vi.mock('../../../lib/agents/delivery-target.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deliveryBackendName: async () => 'tmux',
}));
vi.mock('../../../lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sessionExists: () => Effect.succeed(true),
  isPaneDead: () => Effect.succeed(false),
  sendKeys: (session: string, text: string) => Effect.sync(() => typed(session, text)),
}));

import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { createConversation } from '../../../lib/overdeck/conversations.js';
import { getConversationTriage, settleConversation } from '../../../lib/overdeck/conversation-triage-store.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { senderFromEnv } from '../../../lib/terminal-backends/prompt-guard.js';
import { conversationsRouteLayer } from '../routes/conversations.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { messageUpdates } from '../ws-rpc-message.js';

const ORIGIN = 'http://localhost:3011';
let home: string;
let sends = 0;

const resetAuth = () => {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7204-door-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'origin-internal-token');
  vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'origin-session');
  closeOverdeckDatabase();
  resetAuth();
  typed.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: home, harness: 'claude-code', status: 'active', titleSource: 'manual', title: 'Lead' });
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetAuth();
  rmSync(home, { recursive: true, force: true });
});

const headers = () => ({ host: 'localhost:3011', origin: ORIGIN, cookie: dashboardSessionCookieHeader().split(';')[0]! });

async function overSocket(message: string): Promise<number> {
  const updates = [];
  for await (const update of messageUpdates(headers(), { name: 'lead', body: { message, clientMessageId: `socket-${++sends}` } })) updates.push(update);
  expect(updates.map(({ kind }) => kind)).toEqual(['received', 'answered']);
  return updates[1]!.status;
}

async function overPost(message: string): Promise<number> {
  const request = HttpServerRequest.fromWeb(new Request(`${ORIGIN}/api/conversations/lead/message`, {
    method: 'POST',
    headers: { ...headers(), 'content-type': 'application/json' },
    body: JSON.stringify({ message, clientMessageId: `post-${++sends}` }),
  }));
  const app = Effect.flatMap(HttpRouter.toHttpEffect(conversationsRouteLayer as never), (handler) =>
    Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request));
  return (await Effect.runPromise(Effect.scoped(app) as Effect.Effect<HttpServerResponse.HttpServerResponse>)).status;
}

describe('the sender of a message to a conversation', () => {
  it.each([['the socket', overSocket], ['the POST route', overPost]])('is stored once as the operator when it came over %s', async (_way, send) => {
    expect(await send('please look at the plan')).toBe(200);
    expect(typed).toHaveBeenCalledWith('conv-lead', expect.stringContaining('please look at the plan'));
    expect(getOverdeckDatabase().prepare('SELECT session, preview, origin, sender FROM message_origins').all()).toEqual([
      { session: 'conv-lead', preview: 'please look at the plan', origin: 'typed', sender: senderFromEnv({}).id },
    ]);
  });

  it.each([['the socket of the phone app', overSocket], ['the POST route', overPost]])('PAN-7712: takes a merge-settled conversation out of Settled before the send over %s is answered', async (_way, send) => {
    settleConversation('lead', 'merge', Date.now() - 60_000);
    expect(await send('one more thing')).toBe(200);
    expect(getConversationTriage('lead')).toMatchObject({ settledAt: null, settleReason: null });
  });
});
