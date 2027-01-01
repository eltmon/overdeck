/**
 * Agent browser control routes (PAN-6042, P6 of the browser epic PAN-6035, PRD §5.7).
 *
 * Agents drive the same server browser tabs the operator streams in the dashboard. Every route:
 * the mutation guard on POST/PUT, the caller from the credential (D-3: agent tokens, root with
 * `x-overdeck-browser-agent`, root or a trusted local caller as the operator; anything else
 * 403 `browser_agent_only`), the access gate for agent callers (D-11), the scope check (D-4,
 * inside the operations), a schema-decoded body (400 `bad_request`), then the operation.
 * Errors answer with the PRD D-24 code in `error`.
 *
 *   GET  /api/browser/agent/status       ?tabId=               read:state
 *   GET  /api/browser/agent/tabs                               read:state
 *   GET  /api/browser/agent/notes        ?tabId=               read:state (PAN-6041: unsent Design Mode notes)
 *   POST /api/browser/agent/open         → 201                 tell
 *   POST /api/browser/agent/close        → 204                 tell
 *   POST /api/browser/agent/release      → 204                 tell
 *   POST /api/browser/agent/navigate     status + effects      tell
 *   POST /api/browser/agent/snapshot                           read:state
 *   POST /api/browser/agent/screenshot                         read:state
 *   POST /api/browser/agent/act          { result?, effects }  tell
 *   POST /api/browser/agent/query                              read:state
 *   POST /api/browser/agent/evaluate                           tell
 *   POST /api/browser/agent/wait                               read:state
 *   POST /api/browser/agent/dialog                             tell
 *   POST /api/browser/agent/resize                             tell
 *   POST /api/browser/agent/appearance                         tell
 *   GET  /api/browser/agent-access       settings              admin
 *   PUT  /api/browser/agent-access       partial settings      admin (409 browser_policy_locked)
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import {
  BROWSER_AGENT_ERROR_STATUS,
  BrowserAutomationActInput,
  BrowserAutomationCloseInput,
  BrowserAutomationDialogInput,
  BrowserAutomationEvaluateInput,
  BrowserAutomationNavigateInput,
  BrowserAutomationOpenInput,
  BrowserAutomationQuery,
  BrowserAutomationReleaseInput,
  BrowserAutomationResizeInput,
  BrowserAutomationScreenshotInput,
  BrowserAutomationSetColorSchemeInput,
  BrowserAutomationSnapshotInput,
  BrowserAutomationWaitForInput,
  projectDeckKey,
  type BrowserTabEvent,
  type BrowserExecutionHost,
  type BrowserTabOwner,
  type UiCommand,
} from '@overdeck/contracts';
import { Cause, Effect, Exit, Layer, Schema, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { isAgentBrowserAccessAllowed, type AgentAccessDeps } from '../../../lib/browser/agent-access.js';
import {
  AgentAccessConfigSyntaxError,
  AgentAccessPolicyLockedError,
  AgentAccessSettingsValidationError,
  readAgentAccessSettings,
  saveAgentAccessSettings,
  type AgentAccessSettingsDeps,
} from '../../../lib/browser/agent-access-settings.js';
import { AgentBrowser, type AgentBrowserHost, type RevealRequest } from '../../../lib/browser/agent-browser.js';
import { environmentOf } from '../../../lib/browser/agent-environment.js';
import {
  BROWSER_AGENT_HEADER,
  callerConversationName,
  resolveBrowserCaller,
  type BrowserCaller,
  type BrowserCallerCredential,
  type BrowserCallerDeps,
} from '../../../lib/browser/agent-caller.js';
import { endAgentEnvironment, endAgentObservations } from '../../../lib/browser/agent-observe-end.js';
import type { ObserveRuntime } from '../../../lib/browser/agent-observe-runtime.js';
import { AgentPageOps } from '../../../lib/browser/agent-page-ops.js';
import { agentProfileFor } from '../../../lib/browser/agent-profile.js';
import { BrowserAgentError } from '../../../lib/browser/agent-refs.js';
import { AgentSessions } from '../../../lib/browser/agent-sessions.js';
import type { SignInWatch } from '../../../lib/browser/sign-in/watch.js';
import { defaultNavigationPolicyInput } from '../../../lib/browser/navigation-policy.js';
import { noteOwnerDenial } from '../../../lib/fleet/owner-log.js';
import { ServerBrowser, type ServerBrowserError } from '../../../lib/browser/server-browser.js';
import { onControlTaken } from '../../../lib/browser/tab-control.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { jsonResponse } from '../http-helpers.js';
import { agentRequestOwnerDir } from '../services/agent-requests.js';
import { makeSignInWatch } from '../services/sign-ins.js';
import { publishUiCommand } from '../services/ui-commands.js';
import { readUploadFiles } from '../../../lib/browser/agent-upload.js';
import { BRIDGE_UNSUPPORTED_MESSAGE, NO_BRIDGE_SENTENCE, type BridgeRequest } from '../../../lib/browser/bridge/bridge-protocol.js';
import { chooseBridge, sharedBridgeRegistry, type BridgeRegistry } from '../../../lib/browser/bridge/bridge-registry.js';
import { conversationStartedBy } from '../../../lib/overdeck/conversation-provenance.js';
import { resolveExecutionHost } from '../../../lib/browser/execution-host.js';
import { executionHostDeps } from '../../../lib/browser/server-browser-deps.js';
import { browserErrorAnswer } from './browser.js';
import { isTrustedLocalCaller, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface BrowserAgentRouteDeps {
  readonly credential: (request: HttpServerRequest.HttpServerRequest) => BrowserCallerCredential | null;
  readonly trustedLocal: (request: HttpServerRequest.HttpServerRequest) => boolean;
  readonly callerDeps?: BrowserCallerDeps;
  readonly access?: AgentAccessDeps;
  readonly settings?: AgentAccessSettingsDeps;
  readonly publish: (command: UiCommand) => number;
  readonly deckKeyFor: (owner: BrowserTabOwner) => Promise<string | null>;
  /** The profile agents of an owner use (D-9); default `agentProfileFor` over P8's resolution. */
  readonly agentProfile?: (owner: BrowserTabOwner) => Promise<string>;
  /** PAN-6047 D-10: an owner's default execution host; default the link-aware resolver. */
  readonly defaultExecutionHost?: (owner: BrowserTabOwner, profileId: string) => BrowserExecutionHost;
  /** PAN-6047 D-18: the home environment whose bridge a caller's call goes down, or null. */
  readonly bridgeFor?: (caller: BrowserCaller) => string | null;
  /** PAN-6047: sends a call down a bridge. */
  readonly bridges?: Pick<BridgeRegistry, 'call'>;
  /** PAN-6047: reads an upload's files on this machine before they travel as bytes. */
  readonly readUploads?: (caller: BrowserCaller, paths: readonly string[]) => Promise<ReadonlyArray<{ readonly name: string; readonly buffer: Buffer }>>;
}

async function defaultDeckKeyFor(owner: BrowserTabOwner): Promise<string | null> {
  if (owner.kind !== 'issue') return null;
  const { resolveProjectFromIssueSync } = await import('../../../lib/projects.js');
  const project = resolveProjectFromIssueSync(owner.issueId);
  return project ? projectDeckKey({ key: project.projectKey, name: project.projectName }) : null;
}

/** The production seams; the observe routes (PAN-6043) and the bridge (PAN-6047) reuse them. */
export const browserAgentRouteDeps: BrowserAgentRouteDeps = {
  credential: (request) => resolveRequestCredential(request),
  trustedLocal: (request) => isTrustedLocalCaller(request),
  publish: publishUiCommand,
  deckKeyFor: defaultDeckKeyFor,
  bridgeFor: (caller) =>
    chooseBridge(caller, {
      environments: () => sharedBridgeRegistry().environments(),
      startedBy: (name) => conversationStartedBy(name),
      publicLinkOnly: () => process.env.OVERDECK_PUBLIC_LINK_ONLY === '1',
    }),
  bridges: sharedBridgeRegistry(),
  readUploads: (caller, paths) => readUploadFiles(caller, paths),
};

const ENGINE_MISSING: ReadonlySet<string> = new Set(['engine_not_installed', 'engine_installing', 'driver_missing', 'executable_not_found']);

/** PAN-6047 §5.9: the paths a bridge carries; any other answers 501 `browser_bridge_unsupported`. */
const bridgePaths = (): ReadonlySet<string> => new Set(OPERATIONS.map(([, path]) => String(path)));

/** PAN-6047 §5.9: sends one call down home's bridge; an upload's files go as bytes. */
export async function forwardToBridge(
  environmentId: string,
  call: { readonly method: 'GET' | 'POST'; readonly path: string; readonly query: URLSearchParams; readonly body: unknown },
  caller: Extract<BrowserCaller, { kind: 'agent' }>,
  deps: BrowserAgentRouteDeps,
): Promise<AgentAnswer> {
  if (!bridgePaths().has(call.path) || !deps.bridges) {
    return { status: 501, body: { error: 'browser_bridge_unsupported', message: BRIDGE_UNSUPPORTED_MESSAGE } };
  }
  let body = call.body;
  let uploads: BridgeRequest['uploads'] = [];
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  if (call.path === '/api/browser/agent/act' && record?.action === 'upload' && Array.isArray(record.paths)) {
    // The files are read here, with this machine's checks, and travel as bytes.
    const files = await (deps.readUploads ?? readUploadFiles)(caller, record.paths as string[]);
    uploads = files.map((file, index) => ({ index, name: file.name, base64: file.buffer.toString('base64') }));
    body = { ...record, paths: [] };
  }
  const issue = caller.scopes.find((scope) => scope.kind === 'issue');
  return deps.bridges.call(environmentId, {
    v: 1,
    id: randomUUID(),
    method: call.method,
    path: call.path,
    query: call.query.toString(),
    body,
    caller: {
      agentId: caller.agentId,
      conversation: callerConversationName(caller),
      issueId: issue?.kind === 'issue' ? issue.issueId : null,
      label: caller.label,
    },
    uploads,
  });
}

/** Runs a host effect as a promise that rejects with the typed error itself. */
const runHost = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};

export interface AgentRuntime {
  readonly browser: AgentBrowser;
  readonly pages: AgentPageOps;
  /** PAN-6043: what the observe and environment operations share. */
  readonly observe: ObserveRuntime;
  readonly sessions: AgentSessions;
  /** PAN-7797: the pending sign-ins on this host's tabs. */
  readonly signIns: SignInWatch;
}

/**
 * PAN-6043 D-8: where request_secret delivers an agent caller's secret files: the same owner
 * folder `resolveSelfCaller` + `agentRequestOwnerDir` give that agent or conversation. A
 * conversation caller's id may carry the `conv-` prefix (`x-overdeck-browser-agent`) or not (its
 * token); the folder comes from the conversation's recorded tmux session.
 */
export function browserSecretDir(
  caller: BrowserCaller,
  lookup: (name: string) => { readonly tmuxSession: string } | null = getConversationByName,
): string | null {
  if (caller.kind !== 'agent') return null;
  const conversation = caller.agentKind === 'conversation';
  const agentId = conversation && caller.agentId.startsWith('conv-') ? caller.agentId.slice('conv-'.length) : caller.agentId;
  const tmuxSession = conversation ? (lookup(agentId)?.tmuxSession ?? null) : null;
  return join(agentRequestOwnerDir({ agentId, agentKind: caller.agentKind, role: null, cwd: '', issueId: null, tmuxSession }), 'secrets');
}

const runtimes = new WeakMap<object, AgentRuntime>();

/** One agent runtime per browser host: sessions, the operation layer and the tab-event feed. */
export function runtimeFor(service: ServerBrowser['Service'], deps: BrowserAgentRouteDeps): AgentRuntime {
  const existing = runtimes.get(service);
  if (existing) return existing;
  const listeners = new Set<(event: BrowserTabEvent) => void>();
  const host: AgentBrowserHost = {
    listTabs: async () => (await runHost(service.listTabs({ includeHidden: true }))).tabs,
    viewerCounts: () => runHost(service.viewerCounts),
    openTab: (input) => runHost(service.openTab(input)),
    closeTab: (tabId) => runHost(service.closeTab(tabId)),
    withLiveTab: (tabId, work) => runHost(service.withLiveTab(tabId, work)),
    adjust: (tabId, adjustment) => runHost(service.adjustTab(tabId, adjustment)),
    observeTabEvents: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const agentProfile = deps.agentProfile ?? ((owner: BrowserTabOwner) => agentProfileFor(owner));
  const signIns = makeSignInWatch(service, agentProfile);
  service.keepOpen((tabId) => signIns.holds(tabId));
  const sessions = new AgentSessions({
    tabs: async () => {
      const [tabs, viewers] = await Promise.all([host.listTabs(), host.viewerCounts()]);
      return tabs.map((snapshot) => ({ snapshot, viewers: viewers.get(snapshot.tabId) ?? 0 }));
    },
    claim: (tabId, claim) => runHost(service.claimForAgent(tabId, claim)),
    protect: (tabId, reason) => runHost(service.protect(tabId, reason)),
    closeTab: host.closeTab,
    atTabLimit: () => runHost(service.atTabLimit),
    held: (tabId) => signIns.holds(tabId),
    // PAN-6043 D-17: what the claim set up ends with it; a closed tab needs nothing.
    claimEnded: (tabId) => void runHost(service.withLiveTab(tabId, endAgentObservations)).catch(() => undefined),
  });
  const publishReveal = (request: RevealRequest) => {
    void deps.deckKeyFor(request.owner).then(
      (deckKey) => deps.publish({ id: randomUUID(), type: 'reveal-browser-tab', ...request, deckKey }),
      () => deps.publish({ id: randomUUID(), type: 'reveal-browser-tab', ...request, deckKey: null }),
    );
  };
  const browser = new AgentBrowser({
    host,
    sessions,
    policy: defaultNavigationPolicyInput,
    publishReveal,
    agentProfile,
    // PAN-6047 D-10/D-24: new agent tabs run on the owner's default machine.
    defaultExecutionHost: deps.defaultExecutionHost ?? ((owner, profileId) => resolveExecutionHost(owner, profileId, executionHostDeps)),
    environmentOf,
    signInTabs: (tabs) => signIns.blocked(tabs),
  });
  const pages = new AgentPageOps({ browser, sessions, overdeckHome: getOverdeckHome });
  const observe: ObserveRuntime = { browser, sessions, overdeckHome: getOverdeckHome, secretDir: (caller) => browserSecretDir(caller) };
  // PAN-6043 D-17: a person taking control never drives an offline or intercepted page.
  onControlTaken((tab) => void endAgentEnvironment(tab));
  Effect.runFork(
    Stream.runForEach(service.events, (event) =>
      Effect.sync(() => {
        for (const listener of listeners) listener(event);
        if (event.type === 'opened') signIns.tabOpened(event.snapshot);
        if (event.type === 'closed') {
          sessions.forgetTab(event.tabId);
          signIns.tabClosed(event.tabId);
        }
      }),
    ),
  );
  sessions.start();
  const runtime = { browser, pages, observe, sessions, signIns };
  runtimes.set(service, runtime);
  return runtime;
}

/** An operation's answer: its HTTP status and JSON body (null for 204). The bridge sends it as data. */
export interface AgentAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** The status and JSON body of an operation failure. */
export function agentErrorAnswer(error: unknown): AgentAnswer {
  if (error instanceof BrowserAgentError) {
    return { status: BROWSER_AGENT_ERROR_STATUS[error.code], body: { error: error.code, message: error.message, ...(error.detail ?? {}) } };
  }
  if (error !== null && typeof error === 'object' && '_tag' in error) {
    const tagged = error as { _tag: string };
    if (['BrowserTabNotFoundError', 'BrowserInvalidUrlError', 'BrowserOwnerNotFoundError', 'BrowserTabLimitError', 'BrowserNoHistoryError', 'BrowserUnavailableError', 'BrowserOperationError'].includes(tagged._tag)) {
      return browserErrorAnswer(error as ServerBrowserError);
    }
  }
  return { status: 500, body: { error: 'browser_operation_failed', message: error instanceof Error ? error.message : String(error) } };
}

/** An answer as the HTTP response it stands for. */
export const answerResponse = (answer: AgentAnswer) =>
  answer.body === null ? HttpServerResponse.empty({ status: answer.status }) : jsonResponse(answer.body, { status: answer.status });

/** The JSON answer for an operation failure. */
export function agentErrorResponse(error: unknown) {
  return answerResponse(agentErrorAnswer(error));
}

export type Operation = (input: {
  readonly caller: BrowserCaller;
  readonly runtime: AgentRuntime;
  readonly body: unknown;
  readonly query: URLSearchParams;
  /** PAN-6048: the route's path parameters (`:extensionId`). */
  readonly params: Readonly<Record<string, string | undefined>>;
}) => Promise<AgentAnswer>;

/** An operation's JSON answer (the observe routes, PAN-6043, use it too). */
export const json = (value: unknown, status = 200): AgentAnswer => ({ status, body: value });
export const noContent = (): AgentAnswer => ({ status: 204, body: null });
/** An HTTP response outside the operations (refusals, settings). */
const respond = (value: unknown, status = 200) => jsonResponse(value, { status });

/** Decodes the body with `schema`, or throws `bad_request` with the decoder's message. */
export const decode = <S extends Schema.Top>(schema: S, body: unknown): S['Type'] => {
  const result = Schema.decodeUnknownExit(schema as unknown as Schema.Decoder<unknown>)(body);
  if (Exit.isSuccess(result)) return result.value as S['Type'];
  const message = String(Cause.squash(result.cause) instanceof Error ? (Cause.squash(result.cause) as Error).message : 'Invalid request body.');
  throw new BrowserAgentError('bad_request', message.split('\n').slice(0, 6).join('\n'));
};

const readBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return Symbol.for('invalid-json');
  }
});

export function agentRoute(
  method: 'GET' | 'POST',
  path: HttpRouter.PathInput,
  operation: Operation,
  deps: BrowserAgentRouteDeps,
  /** PAN-7838: answers a request that needs no Overdeck browser, before the access check and the bridge. Null goes on. */
  beforeBrowser?: (input: Omit<Parameters<Operation>[0], 'runtime'>) => Promise<AgentAnswer | null>,
) {
  return HttpRouter.add(
    method,
    path,
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (method === 'POST') {
          const rejection = rejectUnsafeDashboardMutationRequest(request);
          if (rejection) return rejection;
        }
        const body = method === 'POST' ? yield* readBody : {};
        const service = yield* ServerBrowser;
        const params = yield* HttpRouter.params;
        const query = new URL(request.url, 'http://localhost').searchParams;
        const headerValue = request.headers[BROWSER_AGENT_HEADER];
        const agentHeader = typeof headerValue === 'string' ? headerValue : undefined;
        return yield* Effect.promise(async () => {
          try {
            if (typeof body === 'symbol') throw new BrowserAgentError('bad_request', 'The request body is not valid JSON.');
            const caller = await resolveBrowserCaller(
              { credential: deps.credential(request), agentHeader, trustedLocal: deps.trustedLocal(request) },
              deps.callerDeps,
            );
            if ('refused' in caller) return respond({ error: caller.refused, message: caller.message }, 403);
            const early = await beforeBrowser?.({ caller, body, query, params });
            if (early) return answerResponse(early);
            const access = await isAgentBrowserAccessAllowed(caller, deps.access);
            if (!access.allowed) return respond({ error: access.code, message: access.message }, 403);
            // PAN-6047 D-18: an agent of a home machine's conversation drives that home's browser.
            const bridge = caller.kind === 'agent' ? (deps.bridgeFor?.(caller) ?? null) : null;
            if (bridge !== null && caller.kind === 'agent') {
              return answerResponse(await forwardToBridge(bridge, { method, path: String(path), query, body }, caller, deps));
            }
            try {
              return answerResponse(await operation({ caller, runtime: runtimeFor(service, deps), body, query, params }));
            } catch (error) {
              const answer = agentErrorAnswer(error);
              const failed = answer.body as { error?: unknown; reason?: unknown; message?: unknown; vendor?: unknown } | null;
              if (caller.kind === 'agent' && failed?.error === 'browser_vendor_owned') {
                const issue = caller.scopes.find((scope) => scope.kind === 'issue');
                await noteOwnerDenial({
                  actorId: caller.agentKind === 'conversation' ? `conv-${callerConversationName(caller) ?? caller.agentId}` : caller.agentId,
                  issueId: issue?.kind === 'issue' ? issue.issueId : null, vendors: [String(failed.vendor)], what: 'A page', code: 'vendor-owned', reason: String(failed.message),
                });
              }
              // §5.9: an agent on a machine without an engine learns that no home connected its browser.
              if (caller.kind === 'agent' && failed?.error === 'browser_unavailable' && ENGINE_MISSING.has(String(failed.reason)) && typeof failed.message === 'string') {
                return answerResponse({ status: answer.status, body: { ...failed, message: `${failed.message} ${NO_BRIDGE_SENTENCE}` } });
              }
              return answerResponse(answer);
            }
          } catch (error) {
            return agentErrorResponse(error);
          }
        });
      }),
    ),
  );
}

const tabIdQuery = (query: URLSearchParams) => query.get('tabId') ?? undefined;

export const OPERATIONS: ReadonlyArray<readonly ['GET' | 'POST', HttpRouter.PathInput, Operation]> = [
  ['GET', '/api/browser/agent/status', async ({ caller, runtime, query }) => json(await runtime.browser.status(caller, tabIdQuery(query)))],
  ['GET', '/api/browser/agent/tabs', async ({ caller, runtime }) => json(await runtime.browser.tabs(caller))],
  ['GET', '/api/browser/agent/notes', async ({ caller, runtime, query }) => json(await runtime.browser.notes(caller, tabIdQuery(query)))],
  ['POST', '/api/browser/agent/open', async ({ caller, runtime, body }) => json(await runtime.browser.open(caller, decode(BrowserAutomationOpenInput, body)), 201)],
  [
    'POST',
    '/api/browser/agent/close',
    async ({ caller, runtime, body }) => {
      await runtime.browser.close(caller, decode(BrowserAutomationCloseInput, body).tabId);
      return noContent();
    },
  ],
  [
    'POST',
    '/api/browser/agent/release',
    async ({ caller, runtime, body }) => {
      await runtime.browser.release(caller, decode(BrowserAutomationReleaseInput, body).tabId);
      return noContent();
    },
  ],
  [
    'POST',
    '/api/browser/agent/navigate',
    async ({ caller, runtime, body }) => {
      const { status, effects } = await runtime.browser.navigate(caller, decode(BrowserAutomationNavigateInput, body));
      return json({ ...status, effects });
    },
  ],
  ['POST', '/api/browser/agent/snapshot', async ({ caller, runtime, body }) => json(await runtime.pages.snapshot(caller, decode(BrowserAutomationSnapshotInput, body)))],
  ['POST', '/api/browser/agent/screenshot', async ({ caller, runtime, body }) => json(await runtime.pages.screenshot(caller, decode(BrowserAutomationScreenshotInput, body)))],
  ['POST', '/api/browser/agent/act', async ({ caller, runtime, body }) => json(await runtime.pages.act(caller, decode(BrowserAutomationActInput, body)))],
  ['POST', '/api/browser/agent/query', async ({ caller, runtime, body }) => json(await runtime.pages.query(caller, decode(BrowserAutomationQuery, body)))],
  ['POST', '/api/browser/agent/evaluate', async ({ caller, runtime, body }) => json(await runtime.pages.evaluate(caller, decode(BrowserAutomationEvaluateInput, body)))],
  ['POST', '/api/browser/agent/wait', async ({ caller, runtime, body }) => json(await runtime.pages.wait(caller, decode(BrowserAutomationWaitForInput, body)))],
  ['POST', '/api/browser/agent/dialog', async ({ caller, runtime, body }) => json(await runtime.browser.dialog(caller, decode(BrowserAutomationDialogInput, body)))],
  ['POST', '/api/browser/agent/resize', async ({ caller, runtime, body }) => json(await runtime.browser.resize(caller, decode(BrowserAutomationResizeInput, body)))],
  ['POST', '/api/browser/agent/appearance', async ({ caller, runtime, body }) => json(await runtime.browser.appearance(caller, decode(BrowserAutomationSetColorSchemeInput, body)))],
];

function settingsRoutes(deps: BrowserAgentRouteDeps) {
  const settingsError = (error: unknown) => {
    if (error instanceof AgentAccessSettingsValidationError) return respond({ error: 'bad_request', message: error.message }, 400);
    if (error instanceof AgentAccessConfigSyntaxError) return respond({ error: 'config_syntax_error', message: error.message }, 422);
    if (error instanceof AgentAccessPolicyLockedError) {
      return respond({ error: 'browser_policy_locked', message: error.message, organization: error.organization }, 409);
    }
    return respond({ error: 'browser_operation_failed', message: error instanceof Error ? error.message : String(error) }, 500);
  };
  const get = HttpRouter.add(
    'GET',
    '/api/browser/agent-access',
    httpHandler(Effect.promise(() => readAgentAccessSettings(deps.settings).then((value) => respond(value), settingsError))),
  );
  const put = HttpRouter.add(
    'PUT',
    '/api/browser/agent-access',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rejection = rejectUnsafeDashboardMutationRequest(request);
        if (rejection) return rejection;
        const body = yield* readBody;
        if (typeof body === 'symbol') return respond({ error: 'bad_request', message: 'The request body is not valid JSON.' }, 400);
        return yield* Effect.promise(() => saveAgentAccessSettings(body, deps.settings).then((value) => respond(value), settingsError));
      }),
    ),
  );
  return Layer.mergeAll(get, put);
}

/** The agent browser routes; tests pass their own credential and dependency seams. */
export function makeBrowserAgentRouteLayer(deps: BrowserAgentRouteDeps = browserAgentRouteDeps) {
  return Layer.mergeAll(settingsRoutes(deps), ...OPERATIONS.map(([method, path, operation]) => agentRoute(method, path, operation, deps)));
}

export const browserAgentRouteLayer = makeBrowserAgentRouteLayer();
