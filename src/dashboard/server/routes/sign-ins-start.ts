/**
 * Pending sign-ins after a dashboard restart (PAN-7797 FR-9). The watch belongs to the agent
 * browser's runtime, which is made on the first agent call; a stored sign-in needs it at once, so
 * that agents stay off its tab and its end is seen. Making it loads no tab and starts no Chromium.
 */
import { Effect, Layer } from 'effect';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { agentRequests } from '../services/agent-requests.js';
import { browserAgentRouteDeps, runtimeFor } from './browser-agent.js';

export const signInsStartLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* ServerBrowser;
    yield* Effect.sync(() => {
      if (agentRequests.listPending().some((request) => request.kind === 'sign-in')) runtimeFor(service, browserAgentRouteDeps);
    });
  }),
);
