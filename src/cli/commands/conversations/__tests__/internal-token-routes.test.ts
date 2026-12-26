/**
 * PAN-6087: `callDashboard` sends the internal token and no Origin, and the
 * routes it reaches refused that with 403 'Missing origin'. This test drives the
 * real CLI call into the real route layers, so the credential the CLI sends is
 * checked against the guard the dashboard runs. `archive.test.ts` injects a fake
 * `call`, so it never met the route.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { _resetTrustedOriginsForTests } = await import('../../../../dashboard/server/routes/origin-validation.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { conversationArchiveDependencies, conversationsRouteLayer } = await import('../../../../dashboard/server/routes/conversations.js');
const { postAgentPaneChoiceRoute } = await import('../../../../dashboard/server/routes/agents/permissions.js');
const { callDashboard } = await import('../../dashboard-call.js');
const { setConversationArchived } = await import('../archive.js');

const DASHBOARD_URL = 'http://127.0.0.1:3011';
const INTERNAL_TOKEN = 'cli-route-internal-token-0123456789';
const NAME = '20261223-6087';
let home: string;

/** A fetch that answers from the dashboard's route layers. */
async function routeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const webRequest = new Request(input, init);
  const layer = new URL(webRequest.url).pathname.startsWith('/api/agents/') ? postAgentPaneChoiceRoute : conversationsRouteLayer;
  const request = HttpServerRequest.fromWeb(webRequest);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(layer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const body = response.body as { body?: Uint8Array } | null;
  return new Response(body?.body ? new TextDecoder().decode(body.body) : '{}', { status: response.status });
}

function cliOutput() {
  return { log: vi.fn(), error: vi.fn() };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6087-cli-route-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL_TOKEN);
  vi.stubEnv('OVERDECK_DASHBOARD_URL', DASHBOARD_URL);
  // An isolated agent has these set, and callDashboard would then send its bearer.
  vi.stubEnv('OVERDECK_AGENT_TOKEN_FILE', '');
  vi.stubEnv('OVERDECK_DASHBOARD_SOCKET', '');
  vi.stubGlobal('fetch', routeFetch);
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  closeOverdeckDatabase();
  vi.spyOn(conversationArchiveDependencies, 'stopConversationRuntime').mockResolvedValue(undefined);
  vi.spyOn(conversationArchiveDependencies, 'cleanupConversationAttachments').mockResolvedValue(undefined);
  createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, harness: 'claude-code' });
});

afterEach(async () => {
  closeOverdeckDatabase();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  await rm(home, { recursive: true, force: true });
});

describe('the CLI dashboard call against its real routes (PAN-6087)', () => {
  it('archives a conversation', async () => {
    const out = cliOutput();
    expect(await setConversationArchived(NAME, true, {}, out)).toBe(0);
    expect(out.error).not.toHaveBeenCalled();
    expect(getConversationByName(NAME)?.archivedAt).toBeTruthy();
  });

  it('unarchives a conversation', async () => {
    const out = cliOutput();
    await setConversationArchived(NAME, true, {}, out);

    expect(await setConversationArchived(NAME, false, {}, out)).toBe(0);
    expect(out.error).not.toHaveBeenCalled();
    expect(getConversationByName(NAME)?.archivedAt).toBeNull();
  });

  it.each([
    ['/api/conversations/no-such-conversation/pane-choice', 'Conversation not found'],
    ['/api/agents/agent-no-such/pane-choice', 'Agent agent-no-such not found'],
  ])('reaches the handler of %s', async (path, error) => {
    const response = await callDashboard(path, { method: 'POST', body: { selectedIndex: 0, signature: 'x' } });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error });
  });

  it.each([
    ['no token', {} as Record<string, string>],
    ['a wrong token', { [INTERNAL_TOKEN_HEADER]: 'wrong-token' }],
  ])('refuses an archive with %s and no Origin', async (_label, headers) => {
    const response = await fetch(`${DASHBOARD_URL}/api/conversations/${NAME}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Missing origin' });
    expect(getConversationByName(NAME)?.archivedAt).toBeNull();
  });
});
