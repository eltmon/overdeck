/**
 * The routes that a trial of the first day refuses, because they act on the whole computer or on the ports of the
 * Overdeck that started it (PAN-8467, D-9). One global middleware, so no such route needs a check of its own.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { isTrialProcess } from '../../../lib/trial/identity.js';
import { TRIAL_CANNOT_SHOW } from '../../../lib/trial/shared-things.js';
import { jsonResponse } from '../http-helpers.js';
import { gatePathnameCased } from '../route-scopes.js';

/** Every writing method below the path, and the path itself. */
const REFUSED: readonly string[] = [
  '/api/shutdown',
  '/api/tts',
  '/api/versions/self/update',
  '/api/update/install',
  '/api/cloister/start',
  '/api/dev/rebuild',
  '/api/system/restart-dashboard',
  '/api/tailscale',
  '/api/resources/actions', // They empty the one Docker of the computer.
  '/api/prereqs/file-watchers', // It changes a limit of the system.
  '/api/knowledge-viewer/install', // It adds a package to the Node.js of the person.
];

export function isRefusedInTrial(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = gatePathnameCased(url)?.toLowerCase();
  return path !== undefined && REFUSED.some((refused) => path === refused || path.startsWith(`${refused}/`));
}

export const trialGuardLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const { method, url } = yield* HttpServerRequest.HttpServerRequest;
      if (isRefusedInTrial(method, url) && isTrialProcess()) return jsonResponse({ error: TRIAL_CANNOT_SHOW, code: 'trial' }, { status: 409 });
      return yield* httpEffect;
    }),
  { global: true },
);
