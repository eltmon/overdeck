/**
 * Two-ref diff compare routes (PAN-4503).
 *
 * GET /api/diffs/compare?repo=&base=&head=&mode=&file=&ignoreWhitespace=
 *   — files changed between two refs of an allowed local repository; the
 *     patch for one file when `file` is given. No remote or PR required.
 * GET /api/diffs/refs?repo=
 *   — branches, tags and recent commits for the compare picker.
 * GET /api/diffs/review-repos
 *   — every registered project with its review repositories (PAN-6703).
 * GET /api/diffs/branches?repo=
 *   — the local branches of an allowed repository that are ahead of their
 *     base, with stack parents and upstream status (PAN-6703).
 *
 * Refs are shape-checked before the repository is resolved or any git process
 * starts; see src/lib/diffs/compare.ts for the allowed-roots rule.
 */
import type { ReviewReposResponse } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { listReviewBranches } from '../../../lib/diffs/branch-review.js';
import {
  compareRefs,
  listRepoRefs,
  parseCompareMode,
  resolveAllowedDiffRoots,
  resolveCommit,
  resolveCompareRepo,
  validateRefShape,
  type AllowedDiffRoots,
  type CompareError,
  type CompareResponse,
  type CompareResult,
} from '../../../lib/diffs/compare.js';
import { diffOptionsFromSearchParams, type DiffOptions } from '../../../lib/diffs/diff-output.js';
import { configuredBaseFor, listReviewRepos } from '../../../lib/diffs/review-base.js';
import { jsonResponse } from '../http-helpers.js';
import { validateOrigin } from './origin-validation.js';

export interface DiffCompareRouteDependencies {
  allowedRoots: () => Promise<AllowedDiffRoots>;
  listReviewRepos: () => Promise<ReviewReposResponse>;
  configuredBaseFor: (repoRoot: string) => Promise<string | null>;
}

function failureResponse(failure: CompareError) {
  return jsonResponse(failure, { status: 400 });
}

/** The compare query, as `GET /api/diffs/compare` reads it from the URL. */
export interface AllowedCompareQuery {
  repo: string | null;
  base: string | null;
  head: string | null;
  mode: string | null;
  file?: string;
  options?: DiffOptions;
}

/**
 * The compare route's checks and diff, in its order: mode and ref shapes
 * first, then the allowed-repository check, then the commits, then the diff.
 * PAN-6944: the members route calls it for each member's registered checkout,
 * so a member comparison goes through the same allowed-roots door.
 */
export async function compareAllowedRefs(query: AllowedCompareQuery, roots: AllowedDiffRoots): Promise<CompareResult<CompareResponse>> {
  const mode = parseCompareMode(query.mode);
  if (!mode.ok) return mode;
  const base = validateRefShape(query.base);
  if (!base.ok) return base;
  const head = validateRefShape(query.head);
  if (!head.ok) return head;

  const repo = await resolveCompareRepo(query.repo, roots);
  if (!repo.ok) return repo;

  const baseSha = await resolveCommit(repo.value, base.value);
  if (!baseSha.ok) return baseSha;
  const headSha = await resolveCommit(repo.value, head.value);
  if (!headSha.ok) return headSha;

  return compareRefs({
    repoRoot: repo.value,
    base: { ref: base.value, sha: baseSha.value },
    head: { ref: head.value, sha: headSha.value },
    mode: mode.value,
    ...(query.file ? { file: query.file } : {}),
    ...(query.options ? { options: query.options } : {}),
  });
}

async function handleCompare(url: URL, deps: DiffCompareRouteDependencies) {
  const params = url.searchParams;
  const result = await compareAllowedRefs({
    repo: params.get('repo'),
    base: params.get('base'),
    head: params.get('head'),
    mode: params.get('mode'),
    file: params.get('file') || undefined,
    options: diffOptionsFromSearchParams(params),
  }, await deps.allowedRoots());
  return result.ok ? jsonResponse(result.value) : failureResponse(result.failure);
}

export function createDiffCompareRoutes(deps: DiffCompareRouteDependencies) {
  const compareRoute = HttpRouter.add(
    'GET',
    '/api/diffs/compare',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) {
        return jsonResponse({ error: originCheck.error }, { status: 403 });
      }
      const url = new URL(request.url, 'http://localhost');
      return yield* Effect.promise(async () => {
        try {
          return await handleCompare(url, deps);
        } catch (error: unknown) {
          console.error('[diff-compare] compare failed:', error instanceof Error ? error.message : String(error));
          return jsonResponse({ error: 'Internal server error' }, { status: 500 });
        }
      });
    }),
  );

  const refsRoute = HttpRouter.add(
    'GET',
    '/api/diffs/refs',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) {
        return jsonResponse({ error: originCheck.error }, { status: 403 });
      }
      const url = new URL(request.url, 'http://localhost');
      return yield* Effect.promise(async () => {
        try {
          const repo = await resolveCompareRepo(url.searchParams.get('repo'), await deps.allowedRoots());
          if (!repo.ok) return failureResponse(repo.failure);
          return jsonResponse(await listRepoRefs(repo.value));
        } catch (error: unknown) {
          console.error('[diff-compare] refs failed:', error instanceof Error ? error.message : String(error));
          return jsonResponse({ error: 'Internal server error' }, { status: 500 });
        }
      });
    }),
  );

  const reviewReposRoute = HttpRouter.add(
    'GET',
    '/api/diffs/review-repos',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) {
        return jsonResponse({ error: originCheck.error }, { status: 403 });
      }
      return yield* Effect.promise(async () => {
        try {
          return jsonResponse(await deps.listReviewRepos());
        } catch (error: unknown) {
          console.error('[diff-compare] review-repos failed:', error instanceof Error ? error.message : String(error));
          return jsonResponse({ error: 'Internal server error' }, { status: 500 });
        }
      });
    }),
  );

  const branchesRoute = HttpRouter.add(
    'GET',
    '/api/diffs/branches',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) {
        return jsonResponse({ error: originCheck.error }, { status: 403 });
      }
      const url = new URL(request.url, 'http://localhost');
      return yield* Effect.promise(async () => {
        try {
          const repo = await resolveCompareRepo(url.searchParams.get('repo'), await deps.allowedRoots());
          if (!repo.ok) return failureResponse(repo.failure);
          return jsonResponse(await listReviewBranches(repo.value, await deps.configuredBaseFor(repo.value)));
        } catch (error: unknown) {
          console.error('[diff-compare] branches failed:', error instanceof Error ? error.message : String(error));
          return jsonResponse({ error: 'Internal server error' }, { status: 500 });
        }
      });
    }),
  );

  return Layer.mergeAll(compareRoute, refsRoute, reviewReposRoute, branchesRoute);
}

export const diffCompareRouteLayer = createDiffCompareRoutes({
  allowedRoots: resolveAllowedDiffRoots,
  listReviewRepos,
  configuredBaseFor,
});
