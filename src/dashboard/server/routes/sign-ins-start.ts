/**
 * Pending sign-ins after a dashboard restart (PAN-7797 FR-9). The watch belongs to the agent
 * browser's runtime, which is made on the first agent call; a stored sign-in needs it at once, so
 * that agents stay off its tab and its end is seen. Making it loads no tab and starts no Chromium.
 *
 * Sign-ins in the person's own browser (PAN-7838) need no runtime: their end is watched from here on.
 */
import { Effect, Layer } from 'effect';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { agentRequests } from '../services/agent-requests.js';
import { ownSignIns } from '../services/sign-ins.js';
import { browserAgentRouteDeps, runtimeFor } from './browser-agent.js';

export const signInsStartLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* ServerBrowser;
    yield* Effect.sync(() => {
      ownSignIns.resume();
      if (agentRequests.listPending().some((request) => request.signIn)) runtimeFor(service, browserAgentRouteDeps);
    });
  }),
);
