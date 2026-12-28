/**
 * PAN-7686: the organizations of the `gh` account and the repositories of one of them, read from GitHub now.
 *
 * - `GET /api/github/organizations` (`read:state`)
 * - `GET /api/github/organizations/repositories?org=&after=&archived=1&forks=1` (`read:state`): one page of 100
 *
 * Agents, linked machines and team members hold `read:state` too, so both also ask for a person's credential. A read
 * that GitHub did not answer is a 200 with `problem`. A person waits for each of them, so they run in the foreground
 * lane. Nothing is kept: not here, and not by the browser's HTTP cache.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { readOrganizationRepositories, readOrganizations } from '../../../lib/github-organizations.js';
import { withDeliberateLane } from '../../../lib/network/network-call.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const ORGANIZATION_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const MAX_CURSOR_LENGTH = 200;

const noStore = (body: unknown, status = 200) => jsonResponse(body, { status, headers: { 'Cache-Control': 'no-store' } });
const onlyAPerson = () => noStore({ error: 'Only a person can do this' }, 403);

const organizationsRoute = HttpRouter.add(
  'GET',
  '/api/github/organizations',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isPersonCredential(resolveRequestCredential(request))) return onlyAPerson();
    return noStore(yield* Effect.promise(() => withDeliberateLane(() => readOrganizations())));
  })),
);

const repositoriesRoute = HttpRouter.add(
  'GET',
  '/api/github/organizations/repositories',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isPersonCredential(resolveRequestCredential(request))) return onlyAPerson();
    const query = new URL(request.url, 'http://localhost').searchParams;
    const org = query.get('org') ?? '';
    const after = query.get('after') || null;
    if (!ORGANIZATION_LOGIN.test(org)) return noStore({ error: 'org must be the login of a GitHub organization' }, 400);
    if (after !== null && after.length > MAX_CURSOR_LENGTH) return noStore({ error: 'after must be the next of the page before' }, 400);
    const asked = { org, after, archived: query.get('archived') === '1', forks: query.get('forks') === '1' };
    return noStore(yield* Effect.promise(() => withDeliberateLane(() => readOrganizationRepositories(asked))));
  })),
);

export const githubOrganizationsRouteLayer = Layer.mergeAll(organizationsRoute, repositoriesRoute);
