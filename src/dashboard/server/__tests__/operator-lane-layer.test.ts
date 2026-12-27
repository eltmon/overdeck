/** PAN-7396: an operator's action runs in the foreground lane; polling, webhooks and hooks do not. */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';
import { afterEach, describe, expect, it } from 'vitest';

import { currentNetworkLane, isDeliberate } from '../../../lib/network/network-call.js';
import { jsonResponse } from '../http-helpers.js';
import { isOperatorAction, operatorLaneLayer } from '../operator-lane-layer.js';
import { httpHandler } from '../routes/http-handler.js';

const seen = () => `${currentNetworkLane() ?? 'none'}${isDeliberate() ? ', deliberate' : ''}`;

/** The lane seen by a promise, after other fibers had their turn, and after a real wait. */
const report = httpHandler(Effect.gen(function* () {
  const lanes: string[] = [];
  for (let turn = 0; turn < 5; turn += 1) {
    yield* Effect.yieldNow;
    lanes.push(yield* Effect.promise(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return seen();
    }));
    yield* Effect.sleep('1 millis');
  }
  const lane = Effect.promise(async () => seen());
  lanes.push(...yield* Effect.all([lane, lane], { concurrency: 'unbounded' }));
  return jsonResponse({ lanes: [...new Set(lanes)] });
}));

const web = HttpRouter.toWebHandler(Layer.mergeAll(
  operatorLaneLayer,
  HttpRouter.add('GET', '/api/x', report),
  HttpRouter.add('POST', '/api/x', report),
  HttpRouter.add('POST', '/api/webhooks/github', report),
), { disableLogger: true });
afterEach(() => web.dispose());

const lanes = async (method: string, path: string) => {
  const response = await web.handler(new Request(`http://dashboard.test${path}`, { method }));
  return (await response.json() as { lanes: string[] }).lanes;
};

describe('operatorLaneLayer', () => {
  it('keeps the lanes of requests that run at the same time apart', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => (
      i % 3 === 0 ? lanes('POST', '/api/x') : i % 3 === 1 ? lanes('GET', '/api/x') : lanes('POST', '/api/webhooks/github'))));
    expect(answers).toEqual(answers.map((_, i) => (i % 3 === 0 ? ['foreground, deliberate'] : ['none'])));
  });

  it.each([
    ['POST', '/api/issues/PAN-1/merge', true],
    ['DELETE', '/api/x?y=1', true],
    ['GET', '/api/issues', false],
    ['POST', '/api/webhooks/github', false],
    ['POST', '/api/internal/events', false],
    ['POST', '/api/hooks/turn-complete', false],
    ['POST', '/api/agents/agent-pan-1/heartbeat', false],
    ['POST', '/api/agents/agent-pan-1/message', true],
  ])('%s %s: %s', (method, url, expected) => {
    expect(isOperatorAction(method, url)).toBe(expected);
  });
});
