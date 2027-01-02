import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { HttpRouter, HttpServerRequest } from 'effect/http';
// PAN-2421: a large module. Loaded here, it takes none of the first test's 5 s.
import { postAgentDeliveryMethodRoute } from '../agents/control.js';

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
