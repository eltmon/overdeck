/**
 * PAN-7685: what changed in a project since a person was last there.
 *
 * - `POST /api/registered-projects/news/seen` (`approve`), body `{ key, seenToMs }`: a person looked at the project
 *   page, and its answer was complete up to `seenToMs`. 404 for a key that is not registered.
 *
 * A conversation agent's token holds `approve` too, so the route also asks for a person's credential
 * (`refuseUnlessPerson`). Only the operator reaches it today (`team-member-fence.ts`), so the look is the operator's.
 * It asks no other host for anything and does not count as a page opening (`page-open.ts`).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { noteProjectSeen } from '../../../lib/overdeck/project-seen.js';
import { listProjectsSync } from '../../../lib/projects.js';
import type { SocialPrincipalKey } from '../../../lib/teams/team-social.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import { parseObject, refuseUnlessPerson } from './project-personal.js';

const PERSON: SocialPrincipalKey = 'operator';

const seenRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/news/seen',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const { key, seenToMs } = parseObject(yield* request.text);
    if (typeof key !== 'string' || typeof seenToMs !== 'number' || !Number.isSafeInteger(seenToMs) || seenToMs < 0) {
      return jsonResponse({ error: 'key must be a project key and seenToMs a time in ms' }, { status: 400 });
    }
    if (!listProjectsSync().some((project) => project.key === key)) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    noteProjectSeen(PERSON, key, seenToMs, Date.now());
    return jsonResponse({ ok: true });
  })),
);

export const projectNewsRouteLayer = Layer.mergeAll(seenRoute);
