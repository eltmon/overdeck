/**
 * `POST /api/ui/open { path, line?, column?, dryRun?, xbrief? }` (PAN-5349 O-D3), operate.
 *
 * Resolves an absolute path to an explorer root: scratch workspace, feature workspace,
 * project, then a project target or target-path workspace (PAN-6653), and, unless
 * `dryRun`, publishes an `open-path` UI command to the open dashboard tabs. `pan open`
 * and the `/open` link call it. It runs `realpath` and `stat` on the given path, and,
 * only for a path outside every project, `git rev-parse` in its folder to name the
 * repository root. It never lists a directory or reads file contents.
 *
 * `xbrief: true` says the caller found an xBRIEF plan in the file (PAN-7058). When no
 * explorer root holds it, the answer is `{ xbrief, path, delivered }` and an `open-xbrief`
 * command instead of an error. The tab then reads the file through `pan.readFileAtPath`,
 * which decides whether it may.
 *
 * The repo form `{ repo, path?, line?, column?, ref?, dryRun? }` (PAN-6657)
 * opens a portable link: `locateRepoLink` finds this machine's checkout of
 * the repo that holds the repo-relative path, and the absolute flow continues
 * from there. Its errors are `invalid-link` (400), `repo-not-found` and
 * `not-in-checkout` (404), never an absolute-path error.
 */
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';
import { projectDeckKey, resolvePathRoot, type UiCommand, type UiOpenResolution } from '@overdeck/contracts';

import { listProjectsAsync } from '../../../lib/projects.js';
import { listProjectTargets, listWorkspaces } from '../../../lib/workspaces/resolver.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveExplorerRoot } from '../services/explorer/roots.js';
import { gitTopInfo, suggestForOutsidePath, type OutsideSuggestion } from '../services/open-path-suggestion.js';
import { checkLinkRef, locateRepoLink, parseRepoForm, type RepoLinkCheckout } from '../services/ui-open-repo.js';
import { publishUiCommand } from '../services/ui-commands.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

export interface UiOpenDeps {
  listProjects: () => Promise<readonly { key: string; name?: string; path: string }[]>;
  listScratch: () => Promise<readonly { id: string; path: string; projectId: string }[]>;
  listTargets: () => Promise<readonly { projectKey: string; path: string }[]>;
  realpath: (path: string) => Promise<string>;
  stat: (path: string) => Promise<{ isDirectory(): boolean }>;
  resolveRoot: (rootId: string) => Promise<{ absPath: string; projectKey: string }>;
  suggestOutside: (dir: string, projects: readonly { key: string; path: string }[]) => Promise<OutsideSuggestion>;
  publish: (cmd: UiCommand) => number;
  locateRepoLink: (repo: string, path: string) => Promise<Awaited<ReturnType<typeof locateRepoLink>>>;
  checkLinkRef: (dir: string, path: string, ref: string) => Promise<Awaited<ReturnType<typeof checkLinkRef>>>;
}

const defaultDeps: UiOpenDeps = {
  listProjects: async () => (await listProjectsAsync()).map((p) => ({ key: p.key, name: p.config.name, path: p.config.path })),
  listScratch: async () =>
    listWorkspaces({ kind: 'scratch' })
      .filter((row) => !row.isArchived)
      .map((row) => ({ id: row.id, path: row.path, projectId: row.projectId })),
  listTargets: async () =>
    (await listProjectsAsync()).flatMap((p) => listProjectTargets(p.key).map((t) => ({ projectKey: p.key, path: t.path }))),
  realpath: (path) => realpath(path),
  stat: (path) => stat(path),
  resolveRoot: (rootId) => resolveExplorerRoot(rootId),
  suggestOutside: (dir, projects) => suggestForOutsidePath(dir, projects, { gitTopInfo, realpath }),
  publish: publishUiCommand,
  locateRepoLink: (repo, path) => locateRepoLink(repo, path),
  checkLinkRef: (dir, path, ref) => checkLinkRef(dir, path, ref),
};

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Realpath every candidate; a candidate whose path does not resolve is skipped. */
async function realCandidates<T extends { path: string }>(rows: readonly T[], real: UiOpenDeps['realpath']): Promise<T[]> {
  const resolved = await Promise.all(
    rows.map((row) => real(row.path).then((path) => [{ ...row, path }], () => [])),
  );
  return resolved.flat();
}

export async function handleUiOpen(
  body: Record<string, unknown>,
  overrides: Partial<UiOpenDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultDeps, ...overrides };
  let repoLink: { repo: string; path: string; ref?: string; checkout: RepoLinkCheckout } | null = null;
  let path = body['path'];
  if (body['repo'] !== undefined) {
    const parsed = parseRepoForm(body);
    if (!parsed.ok) return jsonResponse({ error: 'invalid-link', field: parsed.field }, { status: 400 });
    const { repo, path: linkPath } = parsed.form;
    const located = await deps.locateRepoLink(repo, linkPath);
    if (located.kind === 'repo-not-found') return jsonResponse({ error: 'repo-not-found', repo }, { status: 404 });
    if (located.kind === 'not-in-checkout') {
      return jsonResponse({ error: 'not-in-checkout', repo, path: linkPath, projectKey: located.projectKey }, { status: 404 });
    }
    repoLink = { ...parsed.form, checkout: located.checkout };
    path = located.abs;
  }
  if (typeof path !== 'string' || !isAbsolute(path)) {
    return jsonResponse({ error: 'path-must-be-absolute' }, { status: 400 });
  }
  // A repo link never answers an absolute-path error: the file is in the repo
  // but outside the registered project folder or every explorer root.
  const notInCheckout = (link: NonNullable<typeof repoLink>) =>
    jsonResponse(
      { error: 'not-in-checkout', repo: link.repo, path: link.path, projectKey: link.checkout.projectKey },
      { status: 404 },
    );
  const { line, column } = body;
  if ((line !== undefined && !isPositiveInteger(line)) || (column !== undefined && !isPositiveInteger(column))) {
    return jsonResponse({ error: 'invalid-position' }, { status: 400 });
  }
  const dryRun = body['dryRun'] === true;

  let realPath: string;
  let kind: 'file' | 'dir';
  try {
    realPath = await deps.realpath(path);
    kind = (await deps.stat(realPath)).isDirectory() ? 'dir' : 'file';
  } catch {
    return jsonResponse({ error: 'not-found', path }, { status: 404 });
  }

  const [projectRows, scratchRows, targetRows] = await Promise.all([
    deps.listProjects(),
    deps.listScratch(),
    deps.listTargets(),
  ]);
  const [projects, scratch, realTargets] = await Promise.all([
    realCandidates(projectRows, deps.realpath),
    realCandidates(scratchRows, deps.realpath),
    realCandidates(
      [...targetRows, ...scratchRows.map((r) => ({ projectKey: r.projectId, path: r.path }))],
      deps.realpath,
    ),
  ]);
  const seenTargets = new Set<string>();
  const targets = realTargets.filter((t) => {
    const key = `${t.projectKey}\0${t.path}`;
    if (seenTargets.has(key)) return false;
    seenTargets.add(key);
    return true;
  });
  let hit = resolvePathRoot(realPath, projects, scratch, targets);
  // A scratch row may point at the primary checkout or outside the workspaces dir,
  // and resolveExplorerRoot refuses those (D-A4). Such a row must not shadow the
  // project, so a refused scratch root falls back to the project rules.
  let root: { absPath: string; projectKey: string } | null = null;
  if (hit.kind === 'root' && hit.rootId.startsWith('workspace:')) {
    root = await deps.resolveRoot(hit.rootId).catch(() => null);
    if (!root) hit = resolvePathRoot(realPath, projects, [], targets);
  }
  const openAsPlan = () => {
    const delivered = dryRun ? 0 : deps.publish({ id: randomUUID(), type: 'open-xbrief', path: realPath });
    return jsonResponse({ xbrief: true, path: realPath, delivered });
  };
  const isPlan = body['xbrief'] === true && kind === 'file' && !repoLink;
  if (hit.kind === 'outside') {
    if (repoLink) return notInCheckout(repoLink);
    if (isPlan) return openAsPlan();
    const dir = kind === 'dir' ? realPath : dirname(realPath);
    const { folder, suggestion, worktreeOf } = await deps.suggestOutside(dir, projects);
    return jsonResponse(
      { error: 'outside-projects', path, kind, folder, suggestion, ...(worktreeOf ? { worktreeOf } : {}) },
      { status: 404 },
    );
  }
  const target = hit;
  const noRoot = () => {
    if (repoLink) return notInCheckout(repoLink);
    if (isPlan) return openAsPlan();
    return jsonResponse({ error: 'no-root', path, projectKey: target.projectKey }, { status: 404 });
  };
  if (target.kind === 'no-root') return noRoot();

  if (!root) {
    try {
      root = await deps.resolveRoot(target.rootId);
    } catch {
      return noRoot();
    }
  }
  const rel = relative(root.absPath, realPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return noRoot();

  // Decks are keyed by the project's name, root ids by its registered key (PAN-5398).
  const registered = projectRows.find((p) => p.key === root.projectKey);
  const refNotice =
    repoLink?.ref !== undefined
      ? await deps.checkLinkRef(repoLink.checkout.dir, repoLink.path, repoLink.ref).catch(() => null)
      : null;
  const resolution: UiOpenResolution = {
    projectKey: root.projectKey,
    deckKey: registered ? projectDeckKey(registered) : root.projectKey,
    rootId: target.rootId,
    relPath: rel.split(sep).join('/'),
    kind,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(refNotice ? { refNotice } : {}),
  };
  const delivered = dryRun ? 0 : deps.publish({ id: randomUUID(), type: 'open-path', resolution });
  return jsonResponse({ ...resolution, delivered });
}

export function makeUiOpenRoute(overrides: Partial<UiOpenDeps> = {}) {
  return HttpRouter.add(
    'POST',
    '/api/ui/open',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const refused = rejectUnsafeDashboardMutationRequest(request);
      if (refused) return refused;
      const text = yield* request.text;
      let body: Record<string, unknown> = {};
      try {
        body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        return jsonResponse({ error: 'body is not JSON' }, { status: 400 });
      }
      return yield* Effect.promise(() => handleUiOpen(body, overrides));
    }),
  );
}

export const uiOpenRouteLayer = Layer.mergeAll(makeUiOpenRoute());
