/**
 * Dev-server routes (PAN-6047 WI-3, PRD §5.2).
 *
 *   GET /api/browser/dev-servers?issue=&conversation=&all=1   → BrowserDevServerList   (read:state)
 *
 * The caller comes from the credential (`resolveBrowserCaller`): the operator may ask for any
 * owner or for `all=1`; an agent only for an owner in its scopes (none given: its first scope),
 * and `all=1` is refused 403 `browser_no_scope`. Any other credential is 403
 * `browser_agent_only`. At most one of `issue`, `conversation` and `all` (400 otherwise).
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import {
  BROWSER_AGENT_HEADER,
  callerReaches,
  resolveBrowserCaller,
  type BrowserCallerCredential,
  type BrowserCallerDeps,
} from '../../../lib/browser/agent-caller.js';
import { readBrowserConfig } from '../../../lib/browser/config.js';
import { attributeProcess, loadAttributionInputs } from '../../../lib/browser/dev-servers/attribution.js';
import { listPreviewPorts } from '../../../lib/browser/dev-servers/configured-ports.js';
import { DevServers, type DevServerQuery, type DevServersDeps } from '../../../lib/browser/dev-servers/dev-servers.js';
import { collectListeners } from '../../../lib/browser/dev-servers/listeners.js';
import { createWebProbe } from '../../../lib/browser/dev-servers/web-probe.js';
import { CLIPROXY_PORT } from '../../../lib/cliproxy-endpoint.js';
import { OPENAI_COMPATIBLE_PROXY_PORT } from '../../../lib/openai-compatible-proxy.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { workspacePathForIssue } from '../../../lib/workspace/stack-idle-config.js';
import { refusedForwardPorts } from '../forward-ports.js';
import { jsonResponse } from '../http-helpers.js';
import { isTrustedLocalCaller, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface BrowserDevServersRouteDeps {
  readonly credential: (request: HttpServerRequest.HttpServerRequest) => BrowserCallerCredential | null;
  readonly trustedLocal: (request: HttpServerRequest.HttpServerRequest) => boolean;
  readonly callerDeps?: BrowserCallerDeps;
  readonly devServers: () => DevServers;
}

/** Overdeck's own ports, CLIProxy's and the OpenAI-compatible proxy's: never listed. */
export async function devServerRefusedPorts(): Promise<ReadonlySet<number>> {
  return new Set([...(await refusedForwardPorts()), CLIPROXY_PORT, OPENAI_COMPATIBLE_PROXY_PORT]);
}

async function defaultConfiguredPorts(owner: BrowserTabOwner) {
  const cwd =
    owner.kind === 'conversation'
      ? (getConversationByName(owner.name)?.cwd ?? null)
      : owner.kind === 'issue'
        ? workspacePathForIssue(owner.issueId)
        : null;
  return cwd === null ? [] : listPreviewPorts(cwd, await listProjectsAsync());
}

export function defaultDevServersDeps(): DevServersDeps {
  return {
    collect: () => collectListeners(),
    attributionInputs: loadAttributionInputs,
    attribute: (pid, processName, inputs) => attributeProcess(pid, processName, inputs),
    webProbe: createWebProbe(),
    configuredPorts: defaultConfiguredPorts,
    refusedPorts: devServerRefusedPorts,
    portDiscovery: () => readBrowserConfig().network.portDiscovery,
  };
}

let sharedDevServers: DevServers | null = null;

/** The server's one dev-server list, created on first use. */
export function sharedDevServerList(): DevServers {
  sharedDevServers ??= new DevServers(defaultDevServersDeps());
  return sharedDevServers;
}

const defaultDeps: BrowserDevServersRouteDeps = {
  credential: (request) => resolveRequestCredential(request),
  trustedLocal: (request) => isTrustedLocalCaller(request),
  devServers: sharedDevServerList,
};

const json = (body: unknown, status = 200) => jsonResponse(body, { status });

type QueryAnswer = { readonly owner: BrowserTabOwner | null; readonly all: boolean } | { readonly error: string };

function parseQuery(query: URLSearchParams): QueryAnswer {
  const issue = query.get('issue')?.trim();
  const conversation = query.get('conversation')?.trim();
  const allValue = query.get('all');
  const all = allValue === '1' || allValue === 'true';
  if (allValue !== null && !all) return { error: 'all must be 1.' };
  const filters = [issue, conversation].filter((value) => value !== undefined && value !== '').length + (all ? 1 : 0);
  if (filters > 1) return { error: 'Give at most one of issue, conversation and all.' };
  if (issue) return { owner: { kind: 'issue', issueId: issue.toUpperCase() }, all: false };
  if (conversation) return { owner: { kind: 'conversation', name: conversation }, all: false };
  return { owner: null, all };
}

export function makeBrowserDevServersRouteLayer(deps: BrowserDevServersRouteDeps = defaultDeps) {
  const list = HttpRouter.add(
    'GET',
    '/api/browser/dev-servers',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = new URL(request.url, 'http://localhost').searchParams;
        const headerValue = request.headers[BROWSER_AGENT_HEADER];
        const agentHeader = typeof headerValue === 'string' ? headerValue : undefined;
        return yield* Effect.promise(async () => {
          const parsed = parseQuery(query);
          if ('error' in parsed) return json({ error: 'bad_request', message: parsed.error }, 400);
          const caller = await resolveBrowserCaller(
            { credential: deps.credential(request), agentHeader, trustedLocal: deps.trustedLocal(request) },
            deps.callerDeps,
          );
          if ('refused' in caller) return json({ error: caller.refused, message: caller.message }, 403);
          let devQuery: DevServerQuery;
          if (caller.kind === 'operator') {
            devQuery = parsed.owner === null ? { all: true } : { owner: parsed.owner };
          } else {
            if (parsed.all) {
              return json({ error: 'browser_no_scope', message: 'Only the operator can list every dev server.' }, 403);
            }
            const owner = parsed.owner ?? caller.scopes[0];
            if (owner === undefined || !callerReaches(caller, owner)) {
              return json({ error: 'browser_no_scope', message: `${caller.label} cannot list that owner's dev servers.` }, 403);
            }
            devQuery = { owner };
          }
          try {
            return json(await deps.devServers().list(devQuery));
          } catch (error) {
            return json({ error: 'browser_operation_failed', message: error instanceof Error ? error.message : String(error) }, 500);
          }
        });
      }),
    ),
  );
  return Layer.mergeAll(list);
}

export const browserDevServersRouteLayer = makeBrowserDevServersRouteLayer();
