/**
 * PAN-5754 D-3/D-6: how the CLI (and in-pane helpers) authenticate to the dashboard.
 *
 * In an isolated context (`OVERDECK_AGENT_TOKEN_FILE` set by the launcher) the only
 * credential is the agent's own token, sent as `Authorization: Bearer`, and the transport is
 * the agent socket (`OVERDECK_DASHBOARD_SOCKET`). When the socket is missing, refused or blocked,
 * it falls back to the sandbox's HTTP proxy when one is set (the Claude Code sandbox denies Unix
 * sockets), else to loopback TCP (the Codex sandbox). The internal token is never
 * read, created or sent there: no fallback to it exists. Outside an isolated context the
 * behaviour is unchanged: the internal-token header over TCP.
 */
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

import { OVERDECK_AGENT_TOKEN_FILE, OVERDECK_DASHBOARD_SOCKET } from '../agent-isolation/paths.js';
import { ensureInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';

const AGENT_TOKEN_FORMAT = /^odk_[0-9a-f]{64}$/;
/** Socket errors that mean "no agent socket here": retry once over TCP. */
const SOCKET_FALLBACK_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ECONNREFUSED', 'EPERM']);

export class AgentCredentialError extends Error {
  override readonly name = 'AgentCredentialError';
}

export function isIsolatedAgentContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[OVERDECK_AGENT_TOKEN_FILE] ?? '') !== '';
}

/** The agent token, read fresh on each call. Throws `AgentCredentialError` when unreadable or malformed. */
export function readAgentToken(env: NodeJS.ProcessEnv = process.env): string {
  const file = env[OVERDECK_AGENT_TOKEN_FILE];
  if (!file) throw new AgentCredentialError(`${OVERDECK_AGENT_TOKEN_FILE} is not set`);
  let token: string;
  try {
    token = readFileSync(file, 'utf8').trim();
  } catch (error) {
    throw new AgentCredentialError(`cannot read the agent token at ${file}: ${(error as Error).message}`);
  }
  if (!AGENT_TOKEN_FORMAT.test(token)) throw new AgentCredentialError(`the agent token at ${file} is malformed`);
  return token;
}

/** The auth header for a dashboard call from this process. */
export function dashboardAuthHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (isIsolatedAgentContext(env)) return { authorization: `Bearer ${readAgentToken(env)}` };
  return { [INTERNAL_TOKEN_HEADER]: ensureInternalToken() };
}

/** PAN-6042 D-3: the agent identity header the browser agent routes read from a root caller. */
export const BROWSER_AGENT_HEADER = 'x-overdeck-browser-agent';
const BROWSER_AGENT_PATH = '/api/browser/agent/';
/** PAN-6047: the dev-server list (not its stop route) also answers an agent for its own owner. */
const BROWSER_DEV_SERVERS_PATH = '/api/browser/dev-servers';

/**
 * `x-overdeck-browser-agent: <OVERDECK_AGENT_ID>` for a browser agent route called outside an
 * isolated context (there the internal token is root, so the route needs the agent's identity).
 * An isolated agent's token already names it, so it never sends the header.
 */
export function browserAgentHeaders(path: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const agentId = env.OVERDECK_AGENT_ID?.trim();
  const devServerList = path === BROWSER_DEV_SERVERS_PATH || path.startsWith(`${BROWSER_DEV_SERVERS_PATH}?`);
  if (!agentId || isIsolatedAgentContext(env) || !(path.startsWith(BROWSER_AGENT_PATH) || devServerList)) return {};
  return { [BROWSER_AGENT_HEADER]: agentId };
}

/** The caller's headers (casing kept) minus any credential header, plus this process's credential. */
function withAuth(init: RequestInit, env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {};
  const add = (key: string, value: string): void => {
    const lower = key.toLowerCase();
    if (lower !== INTERNAL_TOKEN_HEADER && lower !== 'authorization' && lower !== BROWSER_AGENT_HEADER) headers[key] = value;
  };
  const source = init.headers;
  if (source instanceof Headers) source.forEach((value, key) => add(key, value));
  else if (Array.isArray(source)) for (const [key, value] of source) add(key, value);
  else if (source) for (const [key, value] of Object.entries(source) as Array<[string, string | readonly string[]]>) add(key, typeof value === 'string' ? value : value.join(', '));
  return { ...headers, ...dashboardAuthHeaders(env) };
}

/** Where a raw request goes: the agent socket, or an HTTP proxy that forwards an absolute URL. */
type RawRoute = { socketPath: string; path: string } | { host: string; port: number; path: string; headers: Record<string, string> };

/**
 * The sandbox proxy route for `url`, or null. Inside the Claude Code sandbox no Unix socket can be
 * opened and loopback is unrouted; the sandbox's HTTP proxy (`HTTP_PROXY`, credentials in its URL)
 * forwards a plain-HTTP request for an absolute URL to host loopback.
 */
export function sandboxProxyRoute(url: URL, env: NodeJS.ProcessEnv = process.env): RawRoute | null {
  const proxyUrl = env.HTTP_PROXY || env.http_proxy;
  if (!proxyUrl || url.protocol !== 'http:') return null;
  let proxy: URL;
  try {
    proxy = new URL(proxyUrl);
  } catch {
    return null;
  }
  if (proxy.protocol !== 'http:') return null;
  const auth: Record<string, string> = proxy.username
    ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
    : {};
  return { host: proxy.hostname, port: Number(proxy.port || 80), path: url.href, headers: { host: url.host, ...auth } };
}

async function rawRequest(route: RawRoute, init: RequestInit, headers: Record<string, string>): Promise<Response> {
  const body = init.body == null ? undefined : Buffer.from(await new Response(init.body).arrayBuffer());
  const target = 'socketPath' in route
    ? { socketPath: route.socketPath, path: route.path }
    : { host: route.host, port: route.port, path: route.path };
  const allHeaders = 'socketPath' in route ? headers : { ...headers, ...route.headers };
  return new Promise<Response>((resolve, reject) => {
    const req = httpRequest({
      ...target,
      method: init.method ?? 'GET',
      headers: body === undefined ? allHeaders : { ...allHeaders, 'content-length': String(body.byteLength) },
      ...(init.signal ? { signal: init.signal } : {}),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(key, item);
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * `fetch` against the dashboard with this process's credential. `path` starts with `/api/…`.
 * Any caller-set internal-token or authorization header is replaced.
 */
export async function dashboardFetch(path: string, init: RequestInit = {}, env: NodeJS.ProcessEnv = process.env): Promise<Response> {
  const headers = { ...withAuth(init, env), ...browserAgentHeaders(path, env) };
  const socketPath = isIsolatedAgentContext(env) ? env[OVERDECK_DASHBOARD_SOCKET] : undefined;
  if (socketPath) {
    try {
      return await rawRequest({ socketPath, path }, init, headers);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !SOCKET_FALLBACK_CODES.has(code)) throw error;
    }
  }
  // Lazy: low-level clients import this module for dashboardAuthHeaders without loading config.
  const { getDashboardApiUrl } = await import('../config.js');
  const url = `${getDashboardApiUrl()}${path}`;
  const viaProxy = isIsolatedAgentContext(env) ? sandboxProxyRoute(new URL(url), env) : null;
  if (viaProxy) {
    try {
      return await rawRequest(viaProxy, init, headers);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !SOCKET_FALLBACK_CODES.has(code)) throw error;
    }
  }
  return fetch(url, { ...init, headers });
}
