/**
 * PAN-7685: what changed in a project since a person was last there.
 *
 * - `GET /api/registered-projects/news` (`read:state`): all registered projects, counted from the last look. With
 *   `?project=<key>` only that one, counted from the look before this visit, with its pull requests; 404 for an unknown
 *   key. It writes nothing: a read is no look.
 * - `POST /api/registered-projects/news/seen` (`approve`), body `{ key, seenToMs }`: a person looked at the project
 *   page, and its answer was complete up to `seenToMs`. 404 for a key that is not registered.
 *
 * A conversation agent's token holds `approve` too, so the POST also asks for a person's credential
 * (`refuseUnlessPerson`). Only the operator reaches both today (`team-member-fence.ts`), so the look is the operator's.
 * Neither asks another host for anything, and neither counts as a page opening (`page-open.ts`).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { noteProjectSeen } from '../../../lib/overdeck/project-seen.js';
import { listProjectsSync } from '../../../lib/projects.js';
import type { SocialPrincipalKey } from '../../../lib/teams/team-social.js';
import { jsonResponse } from '../http-helpers.js';
import { readProjectNews } from '../services/project-news.js';
import { httpHandler } from './http-handler.js';
import { parseObject, refuseUnlessPerson } from './project-personal.js';

const PERSON: SocialPrincipalKey = 'operator';

const readRoute = HttpRouter.add(
  'GET',
  '/api/registered-projects/news',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const project = new URL(request.url, 'http://localhost').searchParams.get('project');
    const body = yield* Effect.promise(() => readProjectNews({ person: PERSON, nowMs: Date.now(), ...(project === null ? {} : { project }) }));
    if (project !== null && body.projects.length === 0) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    return jsonResponse(body);
  })),
);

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

export const projectNewsRouteLayer = Layer.mergeAll(readRoute, seenRoute);
