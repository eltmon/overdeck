/**
 * PAN-6230 FR-2: after `pan project rename-key`, a bookmark or old link may
 * still carry a project's former registration key. A full page load of
 * `/command-deck/<former>[/<issue>]` or `/workspaces/new?project=<former>` is
 * answered with a 302 to the same page under the current key. In-app
 * navigation already uses current keys or deck keys, so only page loads need
 * this; it runs on the SPA fallback for extensionless paths only.
 */
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';

import { findProjectByFormerKey } from '../../lib/projects/former-keys.js';
import { loadProjectsConfig } from '../../lib/projects.js';

const COMMAND_DECK = /^\/command-deck\/([^/]+)(\/[^/]+)?\/?$/;

function isCurrentKeyOrName(projects: Record<string, unknown>, value: string): boolean {
  if (value in projects) return true;
  return Object.values(projects).some((entry) => {
    const name = entry && typeof entry === 'object' ? (entry as Record<string, unknown>)['name'] : undefined;
    return typeof name === 'string' && name === value;
  });
}

function currentKeyFor(projects: Record<string, unknown>, value: string): string | null {
  if (isCurrentKeyOrName(projects, value)) return null;
  return findProjectByFormerKey(projects, value);
}

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** The path to redirect to when the URL names a former project key, or null. Pure. */
export function formerProjectKeyRedirect(pathname: string, search: string, projects: Record<string, unknown>): string | null {
  const deck = COMMAND_DECK.exec(pathname);
  if (deck) {
    const segment = decode(deck[1]!);
    const current = segment === null ? null : currentKeyFor(projects, segment);
    return current === null ? null : `/command-deck/${encodeURIComponent(current)}${deck[2] ?? ''}${search}`;
  }
  if (pathname === '/workspaces/new' || pathname === '/workspaces/new/') {
    const params = new URLSearchParams(search);
    const project = params.get('project');
    const current = project === null ? null : currentKeyFor(projects, project);
    if (current === null) return null;
    params.set('project', current);
    return `${pathname}?${params.toString()}`;
  }
  return null;
}

/** The 302 for a former-key page load, or null. Reads the mtime-cached registry asynchronously. */
export function formerProjectKeyRedirectResponse(
  pathname: string,
  search: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse | null> {
  if (!pathname.startsWith('/command-deck/') && !pathname.startsWith('/workspaces/new')) return Effect.succeed(null);
  return loadProjectsConfig().pipe(
    Effect.map((config) => {
      const target = formerProjectKeyRedirect(pathname, search, (config.projects ?? {}) as Record<string, unknown>);
      return target === null ? null : HttpServerResponse.redirect(target, { status: 302 });
    }),
    // A registry that cannot be read serves the SPA shell as before.
    Effect.catch(() => Effect.succeed(null)),
  );
}
