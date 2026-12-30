/**
 * PAN-8130: one POST to the dashboard. It speaks HTTP over `node:net` itself, because loading
 * `node:http` adds 7 ms to every tool call and the built-in web client 35 ms.
 */
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

import type { HookContext } from './context.js';

export interface HttpAnswer {
  status: number;
  body: string;
}

type Sender = Pick<HookContext, 'env' | 'overdeckHome'>;

function firstLine(path: string): string {
  try {
    return (readFileSync(path, 'utf8').split('\n', 1)[0] ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * The one credential header. An isolated agent (OVERDECK_AGENT_TOKEN_FILE set by its launcher)
 * sends its own token and never opens internal-token (PAN-5754). Otherwise the token file comes
 * before the environment: a pane can inherit an old OVERDECK_INTERNAL_TOKEN (PAN-4628).
 */
export function authHeader({ env, overdeckHome }: Sender): [name: string, value: string] {
  if (env.OVERDECK_AGENT_TOKEN_FILE) return ['Authorization', `Bearer ${firstLine(env.OVERDECK_AGENT_TOKEN_FILE)}`];
  return ['x-overdeck-internal-token', firstLine(join(overdeckHome, 'internal-token')) || env.OVERDECK_INTERNAL_TOKEN || ''];
}

/** The body of a chunked answer, or null while its last chunk is missing. */
function dechunk(data: Buffer): Buffer | null {
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const lineEnd = data.indexOf('\r\n', at);
    if (lineEnd === -1) return null;
    const size = Number.parseInt(data.toString('latin1', at, lineEnd), 16);
    if (!(size >= 0)) return null;
    if (size === 0) return Buffer.concat(parts);
    const start = lineEnd + 2;
    if (data.length < start + size + 2) return null;
    parts.push(data.subarray(start, start + size));
    at = start + size + 2;
  }
}

/** Reads an HTTP/1.1 answer. `complete` is false while more bytes must come; then `body` holds what came. */
export function parseAnswer(data: Buffer): (HttpAnswer & { complete: boolean }) | null {
  const headEnd = data.indexOf('\r\n\r\n');
  if (headEnd === -1) return null;
  const head = data.toString('latin1', 0, headEnd);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
  if (!status) return null;
  const rest = data.subarray(headEnd + 4);
  // 1xx: the real answer follows.
  if (status < 200) return parseAnswer(rest);
  if (status === 204 || status === 304) return { status, body: '', complete: true };
  if (/^transfer-encoding:.*\bchunked\b/im.test(head)) {
    const body = dechunk(rest);
    return { status, body: (body ?? Buffer.alloc(0)).toString('utf8'), complete: body !== null };
  }
  const length = /^content-length:[ \t]*(\d+)/im.exec(head)?.[1];
  if (length === undefined) return { status, body: rest.toString('utf8'), complete: false };
  return { status, body: rest.toString('utf8', 0, Number(length)), complete: rest.length >= Number(length) };
}

function postPlain(url: URL, headers: Record<string, string>, body: Buffer, timeoutMs: number): Promise<HttpAnswer | null> {
  return new Promise((resolve) => {
    let data: Buffer = Buffer.alloc(0);
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80) });
    const finish = (): void => {
      clearTimeout(timer);
      socket.destroy();
      const answer = parseAnswer(data);
      resolve(answer && { status: answer.status, body: answer.body });
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish);
    socket.on('close', finish);
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      if (parseAnswer(data)?.complete) finish();
    });
    const head = Object.entries({ Host: url.host, ...headers }).map(([name, value]) => `${name}: ${value}\r\n`).join('');
    socket.write(Buffer.concat([Buffer.from(`POST ${url.pathname}${url.search} HTTP/1.1\r\n${head}\r\n`), body]));
  });
}

async function postTls(url: URL, headers: Record<string, string>, body: Buffer, timeoutMs: number): Promise<HttpAnswer | null> {
  const { request } = await import('node:https');
  return new Promise((resolve) => {
    const finish = (answer: HttpAnswer | null): void => {
      clearTimeout(timer);
      req.destroy();
      resolve(answer);
    };
    const req = request(url, { method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      const answer = (): HttpAnswer => ({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => finish(answer()));
      res.on('error', () => finish(answer()));
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    req.on('error', () => finish(null));
    req.end(body);
  });
}

/** POSTs a JSON text to the dashboard. Null when no answer came in time; it never throws. */
export async function post(ctx: Sender, path: string, body: string, timeoutMs: number): Promise<HttpAnswer | null> {
  try {
    const base = (ctx.env.OVERDECK_DASHBOARD_URL || 'http://localhost:3011').replace(/\/+$/, '');
    const url = new URL(`${base}${path}`);
    const bytes = Buffer.from(body);
    const [authName, authValue] = authHeader(ctx);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(bytes.length),
      // A line break here would end the header; no real token holds one.
      [authName]: authValue.replace(/[\r\n]/g, ''),
      Connection: 'close',
    };
    return await (url.protocol === 'https:' ? postTls : postPlain)(url, headers, bytes, timeoutMs);
  } catch {
    return null;
  }
}
