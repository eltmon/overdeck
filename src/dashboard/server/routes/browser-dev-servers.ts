/**
 * Dev-server routes (PAN-6047 WI-3, PRD §5.2).
 *
 *   GET  /api/browser/dev-servers?issue=&conversation=&all=1  → BrowserDevServerList   (read:state)
 *   POST /api/browser/dev-servers/stop  { pid, port, environmentId? } → 204          (admin)
 *        400 bad_request, 404 not-found, 409 shared-group, 501 unsupported, 502 signal-failed (WI-4, D-16);
 *        with environmentId the stop is forwarded to that machine's door (WI-17), 503 machine-offline
 *
 * The caller comes from the credential (`resolveBrowserCaller`): the operator may ask for any
 * owner or for `all=1`; an agent only for an owner in its scopes (none given: its first scope),
 * and `all=1` is refused 403 `browser_no_scope`. A paired phone reads like the operator
 * (PAN-6051 D-1). Any other credential is 403 `browser_agent_only`. At most one of `issue`, `conversation` and `all` (400 otherwise).
 */
import {
  BrowserStopDevServerInput,
  parseLinkedConversationName,
  type BrowserStopDevServerError,
  type BrowserTabOwner,
} from '@overdeck/contracts';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import {
  BROWSER_AGENT_HEADER,
  callerReaches,
  resolveBrowserCaller,
  type BrowserCaller,
  type BrowserCallerCredential,
  type BrowserCallerDeps,
} from '../../../lib/browser/agent-caller.js';
import { readBrowserConfig } from '../../../lib/browser/config.js';
import { attributeProcess, loadAttributionInputs } from '../../../lib/browser/dev-servers/attribution.js';
import { listPreviewPorts } from '../../../lib/browser/dev-servers/configured-ports.js';
import { DevServers, type DevServerQuery, type DevServersDeps } from '../../../lib/browser/dev-servers/dev-servers.js';
import { sharedLocalhostLabelProxy } from '../../../lib/browser/dev-servers/label-proxy.js';
import { collectListeners } from '../../../lib/browser/dev-servers/listeners.js';
import { DevServerStopError, stopDevServer } from '../../../lib/browser/dev-servers/stop-server.js';
import { createWebProbe } from '../../../lib/browser/dev-servers/web-probe.js';
import { linkFetch } from '../../../lib/anywhere/link-client.js';
import { linksSnapshot } from '../../../lib/anywhere/link-store.js';
import { CLIPROXY_PORT } from '../../../lib/cliproxy-endpoint.js';
import { listLinkedConversations } from '../../../lib/overdeck/linked-conversations.js';
import { linkedRemoteAgents } from '../../../lib/browser/linked-remote-agents.js';
import { OPENAI_COMPATIBLE_PROXY_PORT } from '../../../lib/openai-compatible-proxy.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { workspacePathForIssue } from '../../../lib/workspace/stack-idle-config.js';
import { refusedForwardPorts } from '../forward-ports.js';
import { jsonResponse } from '../http-helpers.js';
import { guardedBody } from './browser.js';
import { isTrustedLocalCaller, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface BrowserDevServersRouteDeps {
  readonly credential: (request: HttpServerRequest.HttpServerRequest) => BrowserCallerCredential | null;
  readonly trustedLocal: (request: HttpServerRequest.HttpServerRequest) => boolean;
  readonly callerDeps?: BrowserCallerDeps;
  readonly devServers: () => DevServers;
  readonly stop: (input: { readonly pid: number; readonly port: number }) => Promise<void>;
  /** WI-17: forwards a stop to a linked machine's door; rejects when it cannot be reached. */
  readonly stopLinked: (environmentId: string, input: { readonly pid: number; readonly port: number }) => Promise<{ status: number; json: unknown }>;
}

const PHONE_READS_AS_OPERATOR: BrowserCaller = { kind: 'operator', label: 'Operator' };

/** Overdeck's own ports, CLIProxy's and the OpenAI-compatible proxy's: never listed. */
export async function devServerRefusedPorts(): Promise<ReadonlySet<number>> {
  return new Set([...(await refusedForwardPorts()), CLIPROXY_PORT, OPENAI_COMPATIBLE_PROXY_PORT]);
}

/** WI-17: the linked machines an owner's dev servers may run on (D-26: operator links only). */
function linkedMachinesFor(owner: BrowserTabOwner): Array<{ environmentId: string; label: string; query: string }> {
  const links = linksSnapshot().filter((link) => link.revokedAt === null && link.access === 'operator');
  const labelOf = (environmentId: string) => links.find((link) => link.environmentId === environmentId)?.label ?? null;
  if (owner.kind === 'conversation') {
    const linked = parseLinkedConversationName(owner.name);
    const label = linked ? labelOf(linked.target) : null;
    return linked && label !== null ? [{ environmentId: linked.target, label, query: `conversation=${encodeURIComponent(linked.name)}` }] : [];
  }
  if (owner.kind !== 'issue') return [];
  const issueId = owner.issueId.toUpperCase();
  const environments = new Set([
    ...linkedRemoteAgents().flatMap((state) => (state.environmentId && state.issueId.toUpperCase() === issueId ? [state.environmentId] : [])),
    ...listLinkedConversations({ readOnly: true }).flatMap((record) =>
      record.row.issueId?.toUpperCase() === issueId && !record.row.releasedTo ? [record.environmentId] : [],
    ),
  ]);
  return [...environments].flatMap((environmentId) => {
    const label = labelOf(environmentId);
    return label === null ? [] : [{ environmentId, label, query: `issue=${encodeURIComponent(issueId)}` }];
  });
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
    labels: {
      enabled: () => readBrowserConfig().network.localhostLabels,
      replaceRoutes: (routes) => sharedLocalhostLabelProxy().replaceRoutes(routes),
    },
    linked: {
      machinesFor: linkedMachinesFor,
      fetch: async (environmentId, query, signal) => {
        const answer = await linkFetch(environmentId, `/api/machines/dev-servers?${query}`, { actor: 'operator', signal });
        if (answer.status !== 200) throw new Error(`the machine answered ${answer.status}`);
        return answer.json;
      },
    },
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
  stop: (input) => stopDevServer(input),
  stopLinked: (environmentId, input) => linkFetch(environmentId, '/api/machines/dev-servers/stop', { method: 'POST', body: input, actor: 'operator' }),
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
          const credential = deps.credential(request);
          // PAN-6051 D-1: a paired phone reads the list like the operator (read only; stop stays admin).
          const caller = credential?.kind === 'phone'
            ? PHONE_READS_AS_OPERATOR
            : await resolveBrowserCaller({ credential, agentHeader, trustedLocal: deps.trustedLocal(request) }, deps.callerDeps);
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
  const stop = HttpRouter.add(
    'POST',
    '/api/browser/dev-servers/stop',
    httpHandler(
      Effect.gen(function* () {
        const { rejection, body } = yield* guardedBody;
        if (rejection) return rejection;
        const input = decodeStopInput(body);
        if (Option.isNone(input)) {
          return json({ error: 'bad_request', message: 'The body must be { pid, port } with a positive pid.' }, 400);
        }
        const { pid, port, environmentId } = input.value;
        if (environmentId !== undefined) {
          // WI-17: the linked machine stops its own server and answers as a local stop would.
          return yield* Effect.promise(async () => {
            try {
              const answer = await deps.stopLinked(environmentId, { pid, port });
              deps.devServers().invalidate();
              return answer.status === 204 ? HttpServerResponse.empty({ status: 204 }) : json(answer.json ?? {}, answer.status);
            } catch (error) {
              return json({ error: 'machine-offline', message: `The linked machine could not be reached: ${error instanceof Error ? error.message : String(error)}` }, 503);
            }
          });
        }
        return yield* Effect.promise(async () => {
          try {
            await deps.stop({ pid, port });
            deps.devServers().invalidate();
            return HttpServerResponse.empty({ status: 204 });
          } catch (error) {
            if (error instanceof DevServerStopError) return json({ error: error.reason, message: error.message }, STOP_STATUS[error.reason]);
            return json({ error: 'signal-failed', message: error instanceof Error ? error.message : String(error) }, 502);
          }
        });
      }),
    ),
  );
  return Layer.mergeAll(list, stop);
}

const decodeStopInput = Schema.decodeUnknownOption(BrowserStopDevServerInput);

const STOP_STATUS: Record<BrowserStopDevServerError, number> = {
  'not-found': 404,
  'shared-group': 409,
  unsupported: 501,
  'signal-failed': 502,
};

export const browserDevServersRouteLayer = makeBrowserDevServersRouteLayer();
