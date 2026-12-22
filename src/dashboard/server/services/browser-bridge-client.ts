/**
 * Home's half of the browser bridge (PAN-6047 WI-20, §5.9 "On home", D-19, D-20, D-25).
 *
 * Opening (D-20): home keeps one bridge to every online link whose access is operator-level, while
 * `browser.network.remote_agents` is true and the link's environment is not in
 * `remote_agents_exceptions`. The link supervisor's descriptor and heartbeat callbacks call
 * `ensure`, so a dropped bridge reopens on the next heartbeat. A peer that answers 404 is an older
 * Overdeck and is not retried until its next descriptor.
 *
 * Running a frame: the routing refusal (D-25), staging of upload bytes under
 * `~/.overdeck/browser/staging/bridge-<uuid>/`, outside every isolated agent's write roots, files
 * created exclusively (0600) and the folder removed after the call, the bridged caller from
 * home's records (bridged-caller.ts), the access gate, then the operation from the agent routes'
 * `OPERATIONS` table with home's runtime. Each POST leaves one activity entry naming the origin,
 * path and status, never a URL or page text. Frames over 32 MiB answer 413.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';

import WebSocket from 'ws';

import { emitActivityEntry, type EmitActivityOptions } from '../../../lib/activity-logger.js';
import { isAgentBrowserAccessAllowed, type AgentAccessDeps } from '../../../lib/browser/agent-access.js';
import {
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_UNSUPPORTED_MESSAGE,
  BROWSER_BRIDGE_PATH,
  parseBridgeRequest,
  type BridgeRequest,
} from '../../../lib/browser/bridge/bridge-protocol.js';
import { bridgedCaller, bridgeRoutingRefusal, type BridgedCallerDeps } from '../../../lib/browser/bridge/bridged-caller.js';
import { readBrowserConfig } from '../../../lib/browser/config.js';
import { defaultLinkTunnelOpener, TunnelOpenError } from '../../../lib/browser/network/linked-socks.js';
import { activeServerBrowser } from '../../../lib/browser/server-browser.js';
import { browserStagingRoot, createStagedFile, makeStagingDir, newStagingDirPath } from '../../../lib/browser/upload-staging.js';
import { getLinkedConversation } from '../../../lib/overdeck/linked-conversations.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { linkedRemoteAgents } from '../../../lib/browser/linked-remote-agents.js';
import type { NormalizedBrowserNetwork } from '../../../lib/config-yaml/browser-network.js';
import { agentErrorAnswer, browserAgentRouteDeps, OPERATIONS, runtimeFor, type AgentAnswer, type AgentRuntime } from '../routes/browser-agent.js';

export interface BridgeAnswerFrame {
  readonly v: 1;
  readonly id: string;
  readonly status: number;
  readonly body: unknown;
}

export interface BridgedRunDeps {
  readonly network: () => Pick<NormalizedBrowserNetwork, 'linkedRouting' | 'linkedRoutingExceptions'>;
  readonly callerDeps: BridgedCallerDeps;
  readonly access: AgentAccessDeps;
  /** Home's agent runtime, or null while the browser service is not built. */
  readonly runtime: () => AgentRuntime | null;
  /** The staging root; default `~/.overdeck/browser/staging`. */
  readonly stagingRoot: () => string;
  readonly activity: (entry: EmitActivityOptions) => void;
}

export const defaultBridgedRunDeps: BridgedRunDeps = {
  network: () => readBrowserConfig().network,
  callerDeps: {
    linkedConversation: (environmentId, name) => getLinkedConversation(environmentId, name)?.row ?? null,
    remoteAgents: (options) => linkedRemoteAgents(options),
    projectForIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  },
  access: {},
  runtime: () => {
    const service = activeServerBrowser();
    return service ? runtimeFor(service, browserAgentRouteDeps) : null;
  },
  stagingRoot: () => browserStagingRoot(),
  activity: emitActivityEntry,
};

const errorCode = (body: unknown): string | null =>
  typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : null;

/** Writes the upload bytes as `<index>-<basename>` (0600) and points the body's `paths` at them. */
async function stageUploads(directory: string, request: BridgeRequest): Promise<unknown> {
  if (request.uploads.length === 0) return request.body;
  const paths: string[] = [];
  for (const upload of [...request.uploads].sort((a, b) => a.index - b.index)) {
    const file = path.join(directory, `${upload.index}-${path.basename(upload.name) || 'upload'}`);
    const handle = await createStagedFile(file);
    try {
      await handle.writeFile(Buffer.from(upload.base64, 'base64'));
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    paths.push(file);
  }
  return { ...(typeof request.body === 'object' && request.body !== null ? request.body : {}), paths };
}

/** Runs one bridged call on home's browser and answers its status and body. */
export async function runBridgedRequest(
  environmentId: string,
  linkLabel: string,
  request: BridgeRequest,
  deps: BridgedRunDeps = defaultBridgedRunDeps,
): Promise<AgentAnswer> {
  const answer = await runChecked(environmentId, linkLabel, request, deps);
  if (request.method === 'POST') {
    const code = answer.status >= 400 ? errorCode(answer.body) : null;
    // The issue comes from home's records (the bridged caller's scope), never the linked machine's claim.
    deps.activity({
      source: 'dashboard',
      level: answer.status >= 400 ? 'warn' : 'info',
      audience: 'diagnostic',
      message: `Browser: agent on ${linkLabel} ${request.path} → ${answer.status}${code ? ` ${code}` : ''}`,
      ...(answer.issueId ? { issueId: answer.issueId } : {}),
    });
  }
  return { status: answer.status, body: answer.body };
}

async function runChecked(
  environmentId: string,
  linkLabel: string,
  request: BridgeRequest,
  deps: BridgedRunDeps,
): Promise<AgentAnswer & { readonly issueId?: string }> {
  const routing = bridgeRoutingRefusal(environmentId, linkLabel, deps.network());
  if (routing) return routing;
  const operation = OPERATIONS.find(([method, route]) => method === request.method && route === request.path)?.[2];
  if (!operation) return { status: 501, body: { error: 'browser_bridge_unsupported', message: BRIDGE_UNSUPPORTED_MESSAGE } };
  const directory = newStagingDirPath('bridge', deps.stagingRoot());
  // Set only after makeStagingDir succeeds: the finally never removes a folder this call did not create.
  let ownsDirectory = false;
  try {
    const caller = bridgedCaller(environmentId, linkLabel, request.caller, directory, deps.callerDeps);
    if ('refused' in caller) return { status: 403, body: { error: caller.refused, message: caller.message } };
    const issueScope = caller.scopes.find((scope) => scope.kind === 'issue');
    const issueId = issueScope?.kind === 'issue' ? issueScope.issueId : undefined;
    const access = await isAgentBrowserAccessAllowed(caller, deps.access);
    if (!access.allowed) return { status: 403, body: { error: access.code, message: access.message }, ...(issueId ? { issueId } : {}) };
    const runtime = deps.runtime();
    if (!runtime) return { status: 503, body: { error: 'browser_unavailable', message: "This machine's browser is not running yet." } };
    try {
      if (request.uploads.length > 0) {
        await makeStagingDir(directory);
        ownsDirectory = true;
      }
      const body = await stageUploads(directory, request);
      // Bridged routes are matched by exact path, so none has path parameters (PAN-6048 added `params`).
      const result = await operation({ caller, runtime, body, query: new URLSearchParams(request.query), params: {} });
      return { ...result, ...(issueId ? { issueId } : {}) };
    } catch (error) {
      return { ...agentErrorAnswer(error), ...(issueId ? { issueId } : {}) };
    }
  } finally {
    if (ownsDirectory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The part of a link the bridge client reads. */
export interface BridgeLink {
  readonly environmentId: string;
  readonly label: string;
  readonly access: string;
  readonly revokedAt: string | null;
}

export interface BrowserBridgeClientDeps {
  readonly network: () => Pick<NormalizedBrowserNetwork, 'remoteAgents' | 'remoteAgentsExceptions'>;
  /** Opens `/ws/browser-bridge` on the link as the operator; rejects `peer-unsupported` on 404. */
  readonly open: (link: BridgeLink) => Promise<WebSocket>;
  readonly run: (environmentId: string, linkLabel: string, request: BridgeRequest) => Promise<AgentAnswer>;
  readonly warn: (message: string) => void;
}

const defaultClientDeps: BrowserBridgeClientDeps = {
  network: () => readBrowserConfig().network,
  open: (link) => defaultLinkTunnelOpener(() => link.label, BROWSER_BRIDGE_PATH)(link.environmentId),
  run: (environmentId, linkLabel, request) => runBridgedRequest(environmentId, linkLabel, request),
  warn: (message) => console.warn(message),
};

/** An upgrade that does not answer within this long fails, so the next heartbeat tries again. */
export const BRIDGE_OPEN_TIMEOUT_MS = 15_000;

/** `open`, failing after BRIDGE_OPEN_TIMEOUT_MS; a socket that opens after that is closed. */
async function openWithin(open: Promise<WebSocket>): Promise<WebSocket> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('the browser bridge upgrade did not answer'));
    }, BRIDGE_OPEN_TIMEOUT_MS);
  });
  try {
    return await Promise.race([open, timeout]);
  } finally {
    clearTimeout(timer);
    if (timedOut) void open.then((late) => late.terminate(), () => undefined);
  }
}

const frameBytes = (data: unknown): number =>
  Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((sum: number, chunk: Buffer) => sum + chunk.length, 0) : Buffer.byteLength(String(data));

export class BrowserBridgeClient {
  private readonly bridges = new Map<string, WebSocket>();
  private readonly opening = new Set<string>();
  /** Peers that answered 404; cleared by their next descriptor. */
  private readonly unsupported = new Set<string>();

  constructor(private readonly deps: BrowserBridgeClientDeps = defaultClientDeps) {}

  /** Keeps the link's bridge open, or closes it when the link no longer gets one (D-20). */
  async ensure(link: BridgeLink, options: { readonly descriptor: boolean }): Promise<void> {
    const environmentId = link.environmentId;
    if (options.descriptor) this.unsupported.delete(environmentId);
    const network = this.deps.network();
    const eligible =
      link.revokedAt === null && link.access === 'operator' && network.remoteAgents && !network.remoteAgentsExceptions.includes(environmentId);
    if (!eligible) {
      this.close(environmentId);
      return;
    }
    if (this.bridges.has(environmentId) || this.opening.has(environmentId) || this.unsupported.has(environmentId)) return;
    this.opening.add(environmentId);
    try {
      const ws = await openWithin(this.deps.open(link));
      this.bridges.set(environmentId, ws);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) void this.answer(ws, link, data);
      });
      ws.on('close', () => {
        if (this.bridges.get(environmentId) === ws) this.bridges.delete(environmentId);
      });
      ws.on('error', () => undefined);
    } catch (error) {
      if (error instanceof TunnelOpenError && error.code === 'peer-unsupported') this.unsupported.add(environmentId);
      else this.deps.warn(`[browser] could not open the browser bridge to ${link.label}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.opening.delete(environmentId);
    }
  }

  /** Closes the bridges of environments that are no longer linked. */
  prune(activeEnvironmentIds: readonly string[]): void {
    const active = new Set(activeEnvironmentIds);
    for (const environmentId of [...this.bridges.keys()]) if (!active.has(environmentId)) this.close(environmentId);
    for (const environmentId of [...this.unsupported]) if (!active.has(environmentId)) this.unsupported.delete(environmentId);
  }

  has(environmentId: string): boolean {
    return this.bridges.has(environmentId);
  }

  private close(environmentId: string): void {
    const ws = this.bridges.get(environmentId);
    this.bridges.delete(environmentId);
    ws?.close(1000, 'Browser bridge not wanted');
  }

  private async answer(ws: WebSocket, link: BridgeLink, data: unknown): Promise<void> {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data as Buffer[]).toString('utf8') : String(data);
    const request = parseBridgeRequest(text);
    if (!request) return;
    const answer: AgentAnswer =
      frameBytes(data) > BRIDGE_MAX_FRAME_BYTES
        ? { status: 413, body: { error: 'browser_bridge_too_large', message: 'The browser command is larger than 32 MiB.' } }
        : await this.deps.run(link.environmentId, link.label, request).catch((error: unknown) => agentErrorAnswer(error));
    const frame: BridgeAnswerFrame = { v: 1, id: request.id, status: answer.status, body: answer.body };
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }
}
