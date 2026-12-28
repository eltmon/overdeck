/**
 * PAN-7679: the operator's stars and last use of the registered projects, and which projects visible pages name.
 *
 * - `GET /api/registered-projects/personal` (`read:state`)
 * - `POST /api/registered-projects/personal/star` (`approve`), body `{ key, starred }`; 404 for a key that is not registered.
 * - `POST /api/registered-projects/personal/open` (`approve`), body `{ page, seq, projects, used }`: a page's note of the
 *   projects it names, and of those a person used since its note before. Keys that are not registered are dropped.
 *
 * All answer `{ stars, lastUsed, open }`, by registry key and for registered projects only. A conversation agent's
 * token holds `approve` too, so a write also asks for a person's credential: a dashboard session, a paired device or a
 * paired phone. No route here asks another host for anything, and none counts as a page opening (`page-open.ts`),
 * which would wake the GitHub reader.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { listProjectPersonal, noteProjectsUsed, setProjectStar } from '../../../lib/overdeck/project-personal.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { listOpenProjects, noteOpenProjects } from '../services/open-projects.js';
import { resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { validateOrigin } from './origin-validation.js';

export interface ProjectPersonalBody {
  /** Registry keys of the starred projects. */
  stars: string[];
  /** Registry key → server time of the last use, in ms. */
  lastUsed: Record<string, number>;
  /** Registry keys of the projects that a visible page names. */
  open: string[];
}

function registeredKeys(): Set<string> {
  return new Set(listProjectsSync().map((project) => project.key));
}

function personalBody(registered: ReadonlySet<string>): ProjectPersonalBody {
  const rows = listProjectPersonal().filter((row) => registered.has(row.key));
  return {
    stars: rows.filter((row) => row.starredAtMs !== null).map((row) => row.key),
    lastUsed: Object.fromEntries(rows.flatMap((row) => (row.lastUsedAtMs === null ? [] : [[row.key, row.lastUsedAtMs]]))),
    open: listOpenProjects(Date.now()).map((project) => project.key).filter((key) => registered.has(key)),
  };
}

/** The 403 for a page of another origin or a credential that is not a person's, else null. */
export function refuseUnlessPerson(request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse | null {
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
  if (!isPersonCredential(resolveRequestCredential(request))) return jsonResponse({ error: 'Only a person can do this' }, { status: 403 });
  return null;
}

/** The object in a request's body; empty for anything else. */
export function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const MAX_PAGE_ID_LENGTH = 64;
const MAX_OPEN_PROJECTS = 20;

interface OpenBody {
  page: string;
  seq: number;
  projects: string[];
  used: string[];
}

function openBodyOf(body: Record<string, unknown>): OpenBody | null {
  const { page, seq, projects, used } = body;
  const isKeys = (value: unknown): value is string[] => Array.isArray(value) && value.every((key) => typeof key === 'string');
  if (typeof page !== 'string' || page.length < 1 || page.length > MAX_PAGE_ID_LENGTH) return null;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
  if (!isKeys(projects) || projects.length > MAX_OPEN_PROJECTS) return null;
  if (!isKeys(used) || used.length > projects.length || !used.every((key) => projects.includes(key))) return null;
  return { page, seq, projects, used };
}

const readRoute = HttpRouter.add(
  'GET',
  '/api/registered-projects/personal',
  httpHandler(Effect.sync(() => jsonResponse(personalBody(registeredKeys())))),
);

const starRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/personal/star',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const { key, starred } = parseObject(yield* request.text);
    if (typeof key !== 'string' || typeof starred !== 'boolean') {
      return jsonResponse({ error: 'key must be a project key and starred true or false' }, { status: 400 });
    }
    const registered = registeredKeys();
    if (!registered.has(key)) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    setProjectStar(key, starred, Date.now());
    return jsonResponse(personalBody(registered));
  })),
);

const openRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/personal/open',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const note = openBodyOf(parseObject(yield* request.text));
    if (!note) return jsonResponse({ error: 'The note needs page, seq, projects (at most 20) and used, a part of projects' }, { status: 400 });
    const registered = registeredKeys();
    const isRegistered = (key: string) => registered.has(key);
    const nowMs = Date.now();
    const [projects, used] = [note.projects.filter(isRegistered), note.used.filter(isRegistered)];
    if (noteOpenProjects({ page: note.page, seq: note.seq, projects, used }, nowMs)) noteProjectsUsed(used, nowMs);
    return jsonResponse(personalBody(registered));
  })),
);

export const projectPersonalRouteLayer = Layer.mergeAll(readRoute, starRoute, openRoute);
