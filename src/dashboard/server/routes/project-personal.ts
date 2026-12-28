/**
 * PAN-7679, PAN-7684: the operator's stars, last use, tags and sleep of the registered projects, their saved filters,
 * and which projects visible pages name.
 *
 * - `GET /api/registered-projects/personal` (`read:state`)
 * - `POST /api/registered-projects/personal/star` (`approve`), body `{ key, starred }`; 404 for a key that is not registered.
 * - `POST /api/registered-projects/personal/open` (`approve`), body `{ page, seq, projects, used }`: a page's note of the
 *   projects it names, and of those a person used since its note before. Keys that are not registered are dropped.
 * - `POST /api/registered-projects/personal/change` (`approve`), body `{ keys, change }`: one change to several projects.
 *   Keys that are not registered are dropped. The answer also has `changed`, the keys that differ now.
 * - `POST /api/registered-projects/personal/filters` (`approve`), body `{ save }` or `{ remove: id }`.
 *
 * All answer a `ProjectPersonalBody`, by registry key and for registered projects only. A conversation agent's
 * token holds `approve` too, so a write also asks for a person's credential: a dashboard session, a paired device or a
 * paired phone. No route here counts as a page opening (`page-open.ts`), which would wake the GitHub reader. And none
 * asks another host for anything, with one exception: opening a project that rested checks it once, without the answer
 * waiting for that (PAN-7684).
 */
import {
  MAX_FILTER_NAME_LENGTH, PROJECT_FILTER_CONDITIONS, type ProjectChange, type ProjectFilterCondition, type SavedProjectFilter,
} from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import {
  changeProjects, listProjectFilters, listProjectPersonal, listProjectTags, noteProjectsUsed, projectTagOf, removeProjectFilter,
  saveProjectFilter, setProjectStar,
} from '../../../lib/overdeck/project-personal.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { isProjectResting } from '../../../lib/projects/resting.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { listOpenProjects, noteOpenProjects } from '../services/open-projects.js';
import { readProjectFreshness, resetProjectLook } from '../services/project-freshness.js';
import { refreshProject } from '../services/project-refresh.js';
import { lookAtSleep } from '../services/project-sleep.js';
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
  /** Registry key → server time since when it is asleep, in ms. */
  asleep: Record<string, number>;
  /** Registry key → its tags. */
  tags: Record<string, string[]>;
  filters: SavedProjectFilter[];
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
    asleep: Object.fromEntries(rows.flatMap((row) => (row.asleepAtMs === null ? [] : [[row.key, row.asleepAtMs]]))),
    tags: Object.fromEntries([...listProjectTags()].filter(([key]) => registered.has(key))),
    filters: listProjectFilters(),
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
const MAX_CHANGED_PROJECTS = 1000;
const MAX_FILTER_TAGS = 20;
const MAX_FILTER_TEXT_LENGTH = 200;

function changeOf(value: unknown): ProjectChange | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, tag: rawTag } = value as Record<string, unknown>;
  if (kind === 'star' || kind === 'unstar' || kind === 'sleep' || kind === 'wake') return { kind };
  if (kind !== 'tag' && kind !== 'untag') return null;
  const tag = projectTagOf(rawTag);
  return tag === null ? null : { kind, tag };
}

function filterOf(value: unknown): Omit<SavedProjectFilter, 'id'> | null {
  if (typeof value !== 'object' || value === null) return null;
  const { name: rawName, condition, tags: rawTags, text } = value as Record<string, unknown>;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name.length < 1 || name.length > MAX_FILTER_NAME_LENGTH) return null;
  if (condition !== null && !PROJECT_FILTER_CONDITIONS.includes(condition as ProjectFilterCondition)) return null;
  if (!Array.isArray(rawTags) || rawTags.length > MAX_FILTER_TAGS) return null;
  const tags = rawTags.flatMap((tag) => projectTagOf(tag) ?? []);
  if (tags.length < rawTags.length) return null;
  if (typeof text !== 'string' || text.length > MAX_FILTER_TEXT_LENGTH) return null;
  return { name, condition: condition as ProjectFilterCondition | null, tags, text };
}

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

/** Facts younger than this are not read again when a sleeping project opens. */
const JUST_CHECKED_MS = 60_000;

/** The sleep and the ages of the projects are right in the next answer about them. */
async function lookAgain(): Promise<void> {
  await lookAtSleep();
  resetProjectLook();
}

/** Projects that rested are on a page now. Each is checked once: a later note finds it awake. */
async function wakeOpened(keys: readonly string[]): Promise<void> {
  await lookAgain();
  const nowMs = Date.now();
  const known = await readProjectFreshness(nowMs).catch(() => null);
  for (const key of keys) {
    const facts = Object.values(known?.projects.find((project) => project.key === key)?.facts ?? {});
    if (facts.length > 0 && facts.every((fact) => fact.at !== null && nowMs - fact.at < JUST_CHECKED_MS)) continue;
    void refreshProject(key).catch((error: unknown) => {
      console.warn(`[project-sleep] ${key} was opened, but not checked: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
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
    if (noteOpenProjects({ page: note.page, seq: note.seq, projects, used }, nowMs)) {
      noteProjectsUsed(used, nowMs);
      const rested = projects.filter(isProjectResting);
      if (rested.length > 0) yield* Effect.promise(() => wakeOpened(rested));
    }
    return jsonResponse(personalBody(registered));
  })),
);

const changeRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/personal/change',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const { keys, change: rawChange } = parseObject(yield* request.text);
    const change = changeOf(rawChange);
    if (!change || !Array.isArray(keys) || keys.length < 1 || keys.length > MAX_CHANGED_PROJECTS) {
      return jsonResponse({ error: 'The change needs keys (1 to 1000) and a change; a tag has 1 to 40 characters and no comma' }, { status: 400 });
    }
    const registered = registeredKeys();
    const known = keys.filter((key): key is string => typeof key === 'string' && registered.has(key));
    if (known.length === 0) return jsonResponse({ error: 'None of these projects is registered' }, { status: 400 });
    const changed = changeProjects(known, change, Date.now());
    if (change.kind === 'sleep' || change.kind === 'wake') yield* Effect.promise(lookAgain);
    return jsonResponse({ ...personalBody(registered), changed });
  })),
);

const filtersRoute = HttpRouter.add(
  'POST',
  '/api/registered-projects/personal/filters',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refusal = refuseUnlessPerson(request);
    if (refusal) return refusal;
    const { save, remove } = parseObject(yield* request.text);
    if (typeof remove === 'string' && save === undefined) {
      removeProjectFilter(remove);
      return jsonResponse(personalBody(registeredKeys()));
    }
    const filter = filterOf(save);
    if (!filter || remove !== undefined) {
      return jsonResponse({ error: 'A saved filter needs a name (1 to 60 characters), a condition, tags and text' }, { status: 400 });
    }
    if (!saveProjectFilter(filter, Date.now())) return jsonResponse({ error: 'Remove a saved filter first' }, { status: 400 });
    return jsonResponse(personalBody(registeredKeys()));
  })),
);

export const projectPersonalRouteLayer = Layer.mergeAll(readRoute, starRoute, openRoute, changeRoute, filtersRoute);
