/**
 * PAN-6698: the metered Octokit door (pool `pat`).
 *
 * `createMeteredOctokit(options, caller)` builds an `Octokit` whose every
 * request passes the pause gate first and writes one ledger line after: the
 * caller, the endpoint family and op from the route, the HTTP status and the
 * `x-ratelimit-*` headers. A 403/429 rate-limit refusal records a pause
 * through `recordGitHubRefusal`. One for a burst is sent once more after the
 * pause, and then throws `GitHubRateLimitedError` with the status (PAN-7625).
 * Every other result or error reaches the caller unchanged.
 *
 * Every request also takes its turn in `networkCall`, one page at a time, and
 * one that gets no answer is recorded as `unreachable` (PAN-7396).
 *
 * A `null` caller registers no metering hooks: the issue poller meters each page
 * itself (`recordOctokitPage`), and hooks on its instance would count every
 * request twice. Its lane comes from the enclosing `withGitHubCaller`.
 */

import { Octokit } from '@octokit/rest';
import type { GitHubQuotaCaller } from '@overdeck/contracts';
import { withRequestLimit } from '../time-limit.js';
import { aboutRequest } from './about.js';
import type { Patience } from './burst-pause.js';
import { currentGitHubCaller } from './caller-context.js';
import { familyForRestPath, opForRestPath } from './family.js';
import { gitHubFetch, gitHubNetworkCall, isWriteMethod, withOnceMore } from './github-door.js';
import { assertGitHubCallAllowed, GitHubRateLimitedError } from './pause-gate.js';
import { recordRestResponse } from './rest-meter.js';

const REQUEST_LIMIT_MS = 30_000;

type OctokitOptions = ConstructorParameters<typeof Octokit>[0];

interface RequestShape {
  method?: unknown;
  url?: unknown;
}

function routeOf(request: unknown): { path: string; method: string } {
  const { method, url } = (request ?? {}) as RequestShape;
  return {
    path: typeof url === 'string' ? url : '',
    method: typeof method === 'string' ? method : 'GET',
  };
}

function toHeaders(raw: unknown): Headers {
  const headers = new Headers();
  if (raw && typeof raw === 'object') {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') headers.set(name, String(value));
    }
  }
  return headers;
}

/** The ledger names the ticket that a request is about (PAN-7747). */
function aboutTicket<T>(request: unknown, work: () => T): T {
  const { issue_number: number } = (request ?? {}) as { issue_number?: unknown };
  return typeof number === 'number' ? aboutRequest('issues', [`#${number}`], work) : work();
}

/** An `Octokit` whose requests are gated and metered as `caller` in the PAT pool. */
export function createMeteredOctokit(options: OctokitOptions, caller: GitHubQuotaCaller | null): Octokit {
  const octokit = new Octokit(options);
  /** By the options of a request: every hook gets the same object. */
  const patienceOf = new WeakMap<object, Patience>();

  // Registered first, so it is the innermost: the gate below decides before a call waits for a slot.
  octokit.hook.wrap('request', (request, requestOptions) => {
    const { path, method } = routeOf(requestOptions);
    const by = caller ?? currentGitHubCaller() ?? 'other';
    const signal = requestOptions.request?.signal as AbortSignal | undefined;
    const family = familyForRestPath(path);
    return aboutTicket(requestOptions, () => gitHubNetworkCall({
      caller: by, write: isWriteMethod(method), signal, waitLimitMs: REQUEST_LIMIT_MS, limit: { pool: 'pat', bucket: 'rest', family },
      patience: patienceOf.get(requestOptions),
      ledger: {
        kind: 'call', caller: by, pool: 'pat', bucket: 'rest', cost: 0, estimated: false, outcome: 'ok',
        family, op: opForRestPath(method, path),
      },
    }, () => withRequestLimit(`GitHub ${method} ${path}`, REQUEST_LIMIT_MS, async (limit) => request({
      ...requestOptions,
      request: {
        ...requestOptions.request,
        fetch: (url: string, init: RequestInit) => gitHubFetch((requestOptions.request?.fetch as typeof fetch | undefined) ?? fetch, url, init),
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
      },
    }))));
  });
  if (caller === null) return octokit;

  octokit.hook.before('request', () => {
    assertGitHubCallAllowed(caller, 'pat', 'rest');
  });

  octokit.hook.after('request', async (response, request) => {
    const { path, method } = routeOf(request);
    const { status, headers } = response as { status: number; headers?: unknown };
    await aboutTicket(request, () => recordRestResponse({
      caller, pool: 'pat', path, method,
      response: { ok: true, status, headers: toHeaders(headers) },
    }));
  });

  octokit.hook.error('request', async (error, request) => {
    const { path, method } = routeOf(request);
    const { status, message, response } = (error ?? {}) as {
      status?: unknown; message?: unknown; response?: { headers?: unknown };
    };
    // Octokit reports a failure GitHub never answered (DNS, socket, abort) as
    // status 500 with no `response`: the network door recorded it.
    if (typeof status === 'number' && response !== undefined) {
      const pause = await recordRestResponse({
        caller, pool: 'pat', path, method,
        response: { ok: false, status, headers: toHeaders(response.headers) },
        errorText: typeof message === 'string' ? message : undefined,
      });
      if (pause?.kind === 'secondary') throw Object.assign(new GitHubRateLimitedError(pause, { cause: error }), { status });
    }
    throw error;
  });

  // Registered last, so it is the outermost: the refusal is recorded by then (PAN-7625).
  octokit.hook.wrap('request', (request, requestOptions) => withOnceMore(
    { caller, write: isWriteMethod(routeOf(requestOptions).method) },
    async (patience) => {
      patienceOf.set(requestOptions, patience);
      return request(requestOptions);
    },
  ));

  return octokit;
}
