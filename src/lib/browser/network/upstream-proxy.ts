// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/network/tunnels/browser-network-tunnel-proxy-selection.ts @ e11a9dfb860
// upstream: src/main/browser/network/tunnels/browser-network-tunnel-proxy-connect.ts @ e11a9dfb860
// upstream: src/main/browser/network/tunnels/http-connect-tunnel-socket.ts @ e11a9dfb860
// upstream: src/main/browser/network/tunnels/proxy-handshake-socket.ts @ e11a9dfb860
// upstream: src/shared/network/network-proxy.ts @ e11a9dfb860
/**
 * The owner's upstream proxy for browser tunnels (PAN-6047 WI-11, §5.5, ORCA-30).
 *
 * Selection, on the machine that dials: `browser.network.upstream_proxy.url` (with its Chromium
 * bypass list) wins; else the environment (`HTTPS_PROXY`, `ALL_PROXY`, `HTTP_PROXY`, either case,
 * with `NO_PROXY`). A loopback destination always dials directly. An `http:`/`https:` proxy gets
 * a CONNECT (Basic `Proxy-Authorization` from the URL's credentials); a `socks:`/`socks5:` proxy a
 * SOCKS5 handshake (username/password when the URL has them); any other scheme answers
 * `proxy_unsupported`. Credentials are never put in a message or a log line.
 *
 * Adaptations from Orca: the proxied connection is a plain promise of a connected socket instead
 * of Orca's event-emitting tunnel socket; SOCKS5 with credentials is supported here (Orca hands
 * credential-less SOCKS to its SSH client); an unsupported environment scheme is reported instead
 * of read as no proxy.
 */
import { isIP, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';

import { isLoopbackDestination, matchesProxyBypassRules, normalizeProxyBypassRules } from './proxy-bypass-rules.js';

export type UpstreamProxy =
  | { readonly kind: 'direct' }
  | { readonly kind: 'http'; readonly url: URL }
  | { readonly kind: 'socks5'; readonly url: URL }
  | { readonly kind: 'unsupported'; readonly protocol: string };

export interface UpstreamProxySettings {
  readonly url: string;
  readonly bypass: string;
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
const NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'] as const;
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks5:']);
const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):(\/?)/i;
const MAX_RESPONSE_HEAD_BYTES = 16 * 1024;
const HEAD_TERMINATOR = Buffer.from('\r\n\r\n');

// curl and Chromium treat a scheme-less proxy env value (`host:port`) as an HTTP proxy.
function withDefaultHttpProxyScheme(rawProxy: string): string {
  const scheme = URL_SCHEME_RE.exec(rawProxy);
  const hasScheme = scheme !== null && (scheme[2] === '/' || PROXY_PROTOCOLS.has(`${scheme[1]!.toLowerCase()}:`));
  return hasScheme ? rawProxy : `http://${rawProxy}`;
}

function proxyUrlFromEnvironment(env: Record<string, string | undefined>): string {
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (raw) return withDefaultHttpProxyScheme(raw);
  }
  return '';
}

function bypassFromEnvironment(env: Record<string, string | undefined>): string {
  for (const key of NO_PROXY_ENV_KEYS) {
    if (env[key]) return normalizeProxyBypassRules(env[key]);
  }
  return '';
}

/** The proxy a tunnel to `target` dials through on this machine. */
export function selectUpstreamProxy(
  target: { readonly host: string; readonly port: number },
  settings: UpstreamProxySettings | null,
  env: Record<string, string | undefined>,
): UpstreamProxy {
  if (isLoopbackDestination(target.host)) return { kind: 'direct' };
  const configured = settings?.url.trim() ?? '';
  const fromSettings = configured !== '';
  const raw = fromSettings ? configured : proxyUrlFromEnvironment(env);
  if (!raw) return { kind: 'direct' };
  const bypass = fromSettings ? normalizeProxyBypassRules(settings?.bypass ?? '') : bypassFromEnvironment(env);
  if (matchesProxyBypassRules(target, bypass, fromSettings ? 'chromium' : 'no-proxy')) return { kind: 'direct' };
  const url = URL.parse(raw);
  if (url === null || !url.hostname) return { kind: 'unsupported', protocol: url?.protocol ?? 'invalid' };
  if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'http', url };
  if (url.protocol === 'socks:' || url.protocol === 'socks5:') return { kind: 'socks5', url };
  return { kind: 'unsupported', protocol: url.protocol };
}

export const proxyUnsupportedMessage = (protocol: string) =>
  `The upstream proxy ${protocol.replace(/:$/, '')} is not supported; use an http or socks5 proxy.`;

/** The proxy without credentials, for messages. */
export const redactedProxy = (url: URL) => `${url.protocol}//${url.host}`;

/** A proxied connection that did not open. */
export class UpstreamProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamProxyError';
  }
}

export interface UpstreamProxyDeps {
  /** Opens a TCP connection to the proxy itself. */
  readonly connect: (host: string, port: number) => Socket;
}

const credentialsOf = (url: URL) =>
  url.username || url.password ? { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) } : null;

function awaitConnect(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
}

/** Reads from `socket` until `done` says the handshake reply is complete; answers the leftover bytes. */
function readUntil(socket: Socket, done: (buffered: Buffer) => number | null, label: string): Promise<{ consumed: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.byteLength > MAX_RESPONSE_HEAD_BYTES) return finish(new UpstreamProxyError(`${label} sent too long a reply.`));
      const end = done(buffered);
      if (end === null) return;
      cleanup();
      resolve({ consumed: buffered.subarray(0, end), rest: buffered.subarray(end) });
    };
    const onClose = () => finish(new UpstreamProxyError(`${label} closed the connection during the handshake.`));
    const onError = (error: Error) => finish(new UpstreamProxyError(`${label} failed: ${error.message}`));
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    const finish = (error: Error) => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

function connectRequest(url: URL, target: { readonly host: string; readonly port: number }): string {
  const host = isIP(target.host) === 6 ? `[${target.host}]` : target.host;
  if (!host || /[\s\r\n]/.test(host)) throw new UpstreamProxyError('The tunnel destination is not a valid host.');
  const authority = `${host}:${target.port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  const credentials = credentialsOf(url);
  if (credentials) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

async function connectHttp(url: URL, target: { readonly host: string; readonly port: number }, deps: UpstreamProxyDeps): Promise<Socket> {
  const label = `The upstream proxy ${redactedProxy(url)}`;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const request = connectRequest(url, target);
  let socket: Socket = deps.connect(host, port);
  await awaitConnect(socket).catch((error: Error) => {
    throw new UpstreamProxyError(`${label} could not be reached: ${error.message}`);
  });
  if (url.protocol === 'https:') {
    // The certificate is checked against host; SNI must not carry an IP literal.
    const options: ConnectionOptions = { socket, host, ...(isIP(host) ? {} : { servername: host }) };
    const tls = connectTls(options);
    await new Promise<void>((resolve, reject) => {
      tls.once('secureConnect', () => resolve());
      tls.once('error', (error: Error) => reject(new UpstreamProxyError(`${label} TLS failed: ${error.message}`)));
    });
    socket = tls as unknown as Socket;
  }
  socket.write(request);
  const { consumed, rest } = await readUntil(
    socket,
    (buffered) => {
      const end = buffered.indexOf(HEAD_TERMINATOR);
      return end === -1 ? null : end + HEAD_TERMINATOR.byteLength;
    },
    label,
  );
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(consumed.subarray(0, consumed.indexOf('\r\n')).toString('latin1'))?.[1];
  if (!status?.startsWith('2')) {
    socket.destroy();
    throw new UpstreamProxyError(`${label} refused the connection (HTTP ${status ?? 'malformed reply'}).`);
  }
  if (rest.byteLength > 0) socket.unshift(rest);
  return socket;
}

function socksAddress(host: string): Buffer {
  const family = isIP(host);
  if (family === 4) return Buffer.from([1, ...host.split('.').map(Number)]);
  if (family === 6) {
    const full = host.includes('::') ? expandIpv6(host) : host.split(':');
    return Buffer.concat([Buffer.from([4]), Buffer.from(full.flatMap((group) => { const value = Number.parseInt(group || '0', 16); return [value >> 8, value & 0xff]; }))]);
  }
  const name = Buffer.from(host);
  if (name.byteLength > 255) throw new UpstreamProxyError('The tunnel destination name is too long for SOCKS5.');
  return Buffer.concat([Buffer.from([3, name.byteLength]), name]);
}

function expandIpv6(host: string): string[] {
  const [head, tail] = host.split('::') as [string, string];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => '0'), ...right];
}

const socksReplyLength = (buffered: Buffer): number | null => {
  if (buffered.byteLength < 5) return null;
  const type = buffered[3];
  const length = type === 1 ? 10 : type === 4 ? 22 : type === 3 ? 7 + buffered[4]! : 10;
  return buffered.byteLength >= length ? length : null;
};

async function connectSocks5(url: URL, target: { readonly host: string; readonly port: number }, deps: UpstreamProxyDeps): Promise<Socket> {
  const label = `The upstream proxy ${redactedProxy(url)}`;
  const socket = deps.connect(url.hostname.replace(/^\[|\]$/g, ''), Number(url.port) || 1080);
  await awaitConnect(socket).catch((error: Error) => {
    throw new UpstreamProxyError(`${label} could not be reached: ${error.message}`);
  });
  const credentials = credentialsOf(url);
  socket.write(Buffer.from(credentials ? [5, 2, 0, 2] : [5, 1, 0]));
  const method = (await readUntil(socket, (buffered) => (buffered.byteLength >= 2 ? 2 : null), label)).consumed;
  if (method[0] !== 5 || (method[1] !== 0 && method[1] !== 2) || (method[1] === 2 && !credentials)) {
    socket.destroy();
    throw new UpstreamProxyError(`${label} accepts none of the offered sign-in methods.`);
  }
  if (method[1] === 2 && credentials) {
    const user = Buffer.from(credentials.username);
    const pass = Buffer.from(credentials.password);
    socket.write(Buffer.concat([Buffer.from([1, user.byteLength]), user, Buffer.from([pass.byteLength]), pass]));
    const auth = (await readUntil(socket, (buffered) => (buffered.byteLength >= 2 ? 2 : null), label)).consumed;
    if (auth[1] !== 0) {
      socket.destroy();
      throw new UpstreamProxyError(`${label} refused the username and password.`);
    }
  }
  const port = Buffer.alloc(2);
  port.writeUInt16BE(target.port);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(target.host), port]));
  const { consumed, rest } = await readUntil(socket, socksReplyLength, label);
  if (consumed[1] !== 0) {
    socket.destroy();
    throw new UpstreamProxyError(`${label} could not connect (SOCKS reply ${consumed[1]}).`);
  }
  if (rest.byteLength > 0) socket.unshift(rest);
  return socket;
}

/** Opens `target` through `proxy`; resolves with a socket that carries the destination's bytes. */
export function connectThroughProxy(
  target: { readonly host: string; readonly port: number },
  proxy: Extract<UpstreamProxy, { kind: 'http' | 'socks5' }>,
  deps: UpstreamProxyDeps,
): Promise<Socket> {
  return proxy.kind === 'http' ? connectHttp(proxy.url, target, deps) : connectSocks5(proxy.url, target, deps);
}
