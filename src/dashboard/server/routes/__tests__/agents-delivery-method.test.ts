import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { beforeEach, describe, expect, it } from 'vitest';

import { validateAgentDeliveryMethodOrigin, validateAgentMessageOrigin, validateAgentRuntimeEventAuth } from '../agents.js';
import { postAgentDeliveryMethodRoute } from '../agents/control.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { validateSpecialistAutoCompleteMetadata } from '../specialists.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

describe('agent mutation origin validation', () => {
  beforeEach(() => {
    delete process.env.NODE_ENV;
    process.env.PORT = '3011';
    delete process.env.DASHBOARD_URL;
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    // The token file wins over env (PAN-4628); delete any file a sibling
    // test in this worker's shared OVERDECK_HOME left behind.
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetTrustedOriginsForTests();
  });

  it('rejects cross-origin delivery method POSTs before mutating delivery method', () => {
    const result = validateAgentDeliveryMethodOrigin({
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
      },
    } as any);

    expect(result).toEqual({
      ok: false,
      status: 403,
      body: { error: 'forbidden' },
    });
  });

  it('rejects cross-origin message and tell POSTs before delivering agent instructions', () => {
    const result = validateAgentMessageOrigin({
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
      },
    } as any);

    expect(result.ok).toBe(false);
  });

  it('rejects missing-origin message and tell POSTs before delivering agent instructions', () => {
    const result = validateAgentMessageOrigin({
      method: 'POST',
      headers: {},
    } as any);

    expect(result.ok).toBe(false);
  });

  it('rejects agent runtime event POSTs without the internal token', async () => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';

    const result = await validateAgentRuntimeEventAuth({
      method: 'POST',
      headers: {},
    } as any);

    expect(result.ok).toBe(false);
  });

  it('allows agent runtime event POSTs with the internal token', async () => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';

    const result = await validateAgentRuntimeEventAuth({
      method: 'POST',
      headers: { 'x-overdeck-internal-token': 'test-token' },
    } as any);

    expect(result.ok).toBe(true);
  });
});

describe('specialist auto-complete metadata validation', () => {
  const reviewAgentState = {
    id: 'agent-pan-1134-review',
    issueId: 'PAN-1134',
    workspace: '/tmp/workspace',
    role: 'review',
    model: 'pi',
    status: 'running',
    startedAt: '2026-05-27T00:00:00.000Z',
  } as const;

  it('rejects transcript-only completion without trusted agent metadata', () => {
    const result = validateSpecialistAutoCompleteMetadata(
      'review-agent',
      { issueId: 'PAN-1134', status: 'passed' },
      null,
      null,
    );

    expect(result).toEqual({ ok: false, status: 400, error: 'agentId and role required' });
  });

  it('rejects mismatched specialist role metadata', () => {
    const result = validateSpecialistAutoCompleteMetadata(
      'review-agent',
      { agentId: 'agent-pan-1134-test', issueId: 'PAN-1134', role: 'test', status: 'passed' },
      { ...reviewAgentState, id: 'agent-pan-1134-test', role: 'test' } as any,
      null,
    );

    expect(result).toEqual({ ok: false, status: 403, error: 'role does not match specialist' });
  });

  it('rejects stale session metadata for an active specialist run', () => {
    const result = validateSpecialistAutoCompleteMetadata(
      'review-agent',
      { agentId: 'agent-pan-1134-review', issueId: 'PAN-1134', role: 'review', sessionId: 'old-session', status: 'passed' },
      reviewAgentState as any,
      { state: 'active', lastActivity: '2026-05-27T00:01:00.000Z', claudeSessionId: 'current-session' },
    );

    expect(result).toEqual({ ok: false, status: 403, error: 'session does not match active run' });
  });

  it('allows matching authenticated runtime metadata', () => {
    const result = validateSpecialistAutoCompleteMetadata(
      'review-agent',
      { agentId: 'agent-pan-1134-review', issueId: 'PAN-1134', role: 'review', sessionId: 'current-session', status: 'passed' },
      reviewAgentState as any,
      { state: 'active', lastActivity: '2026-05-27T00:01:00.000Z', claudeSessionId: 'current-session' },
    );

    expect(result).toEqual({ ok: true });
  });
});

async function postDeliveryMethod(deliveryMethod: string) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost:3011/api/agents/agent-none/delivery-method', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3011', Host: 'localhost:3011' },
    body: JSON.stringify({ deliveryMethod }),
  }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(postAgentDeliveryMethodRoute), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ),
    ),
  );
  return response.status;
}

describe('POST /api/agents/:id/delivery-method', () => {
  it('refuses channels, whose transport is gone, and takes auto and tmux (PAN-8474)', async () => {
    expect(await postDeliveryMethod('channels')).toBe(400);
    // Accepted values go on to look the agent up; this one does not exist.
    expect(await postDeliveryMethod('auto')).toBe(404);
    expect(await postDeliveryMethod('tmux')).toBe(404);
  });
});
