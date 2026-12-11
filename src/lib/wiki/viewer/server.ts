/**
 * The read-only localhost wiki viewer server (PAN-6403 D8–D10, D13).
 *
 * Serves one wiki root on 127.0.0.1: a small JSON API the viewer page reads
 * (`/api/info`, `/api/index`, `/api/page`, `/api/stat`, `/api/asset`,
 * `/api/search`), the viewer page for `/` and `/p/*`, and the page's static
 * files from `webDir`. It answers GET and HEAD only, refuses a foreign Host
 * header (DNS rebinding), and exposes nothing outside the wiki root
 * (`resolveInsideWiki`). It writes nothing and starts no timers: the page
 * refetches on window focus instead of a file watcher (D8).
 *
 * Used in-process by `pan knowledge open --native` and bundled into the
 * `@overdeck/okf` package, so it imports Node built-ins and leaf wiki modules
 * only, never the wiki barrel module (NFR-7).
 */
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import { basename, extname, join, sep } from 'node:path';

import { downloadHeaders } from '../../http/download-headers.js';
import { scanWiki } from '../scan.js';
import type { WikiKind, WikiScan } from '../types.js';
import { resolveInsideWiki } from './paths.js';
import { searchWiki } from './search.js';

export const DEFAULT_VIEWER_PORT = 4650;

/** Network confinement for the viewer page (D9): nothing leaves the origin. */
export const VIEWER_PAGE_CSP =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export interface WikiViewerOptions {
  rootDir: string;
  webDir: string;
  port?: number;
}

export interface WikiViewer {
  url: string;
  port: number;
  rootDir: string;
  kind: WikiKind;
  close(): Promise<void>;
}

const MAX_PAGE_BYTES = 5_000_000;
const BINARY_SNIFF_BYTES = 8_000;

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
};

const STATIC_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** The URL of a page: `<url>/` for no page, else `<url>/p/<each segment percent-encoded>`. */
export function viewerPageUrl(viewer: Pick<WikiViewer, 'url'>, page?: string): string {
  if (!page) return `${viewer.url}/`;
  return `${viewer.url}/p/${page.split('/').map(encodeURIComponent).join('/')}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

function json(status: number, value: unknown, headers?: Record<string, string>): Reply {
  return {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(value),
  };
}

function jsonError(status: number, message: string, headers?: Record<string, string>): Reply {
  return json(status, { error: message }, headers);
}

function send(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
  const body = reply.body ?? '';
  res.writeHead(reply.status, { ...reply.headers, 'Content-Length': String(Buffer.byteLength(body)) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

interface ViewerContext {
  rootReal: string;
  webReal: string;
  label: string;
  kind: WikiKind;
}

async function fileKind(real: string): Promise<'file' | 'dir' | 'missing'> {
  try {
    const info = await stat(real);
    if (info.isFile()) return 'file';
    if (info.isDirectory()) return 'dir';
    return 'missing';
  } catch {
    return 'missing';
  }
}

async function pageReply(ctx: ViewerContext, wikiPath: string | null): Promise<Reply> {
  if (wikiPath === null) return jsonError(400, 'Missing path');
  const real = await resolveInsideWiki(ctx.rootReal, wikiPath);
  if (real === null) return jsonError(404, 'Not found');
  const info = await stat(real);
  if (!info.isFile()) return jsonError(404, 'Not found');
  if (info.size > MAX_PAGE_BYTES) return jsonError(413, 'This file is too large to show as a page.');
  const bytes = await readFile(real);
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return jsonError(415, 'This file cannot be shown as a page.');
  }
  return {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    body: bytes.toString('utf8'),
  };
}

async function serveAsset(
  ctx: ViewerContext,
  req: IncomingMessage,
  res: ServerResponse,
  wikiPath: string | null,
): Promise<void> {
  if (wikiPath === null) return send(req, res, jsonError(400, 'Missing path'));
  const real = await resolveInsideWiki(ctx.rootReal, wikiPath);
  if (real === null) return send(req, res, jsonError(404, 'Not found'));
  const info = await stat(real);
  if (!info.isFile()) return send(req, res, jsonError(404, 'Not found'));
  const headers = downloadHeaders(wikiPath, { inline: true, size: info.size });
  delete headers['Accept-Ranges'];
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  sendFile(real, res);
}

/** Streams a file; pipeline destroys the file stream when the response closes early or errors. */
function sendFile(real: string, res: ServerResponse): void {
  pipeline(createReadStream(real), res, () => {});
}

function hasDotSegment(wikiPath: string): boolean {
  return wikiPath.split('/').some((segment) => segment.startsWith('.'));
}

/**
 * The scan as the viewer may expose it (D10). scanWiki skips dot folders and
 * symlinked files, but it reads a dot file such as `.private.md` as a page and
 * follows a symlinked toc.md; the viewer serves neither, so it drops dot-path
 * pages and links, and a reading path whose real path is outside the root.
 */
async function confineScan(rootReal: string, scan: WikiScan): Promise<WikiScan> {
  const toc = scan.toc && (await resolveInsideWiki(rootReal, scan.toc.path)) !== null ? scan.toc : null;
  return {
    ...scan,
    pages: scan.pages.filter((page) => !hasDotSegment(page.path)),
    links: scan.links.filter((link) => !hasDotSegment(link.from) && !hasDotSegment(link.to)),
    toc: toc && {
      ...toc,
      parts: toc.parts.map((part) => ({ ...part, entries: part.entries.filter((entry) => !hasDotSegment(entry.path)) })),
    },
  };
}

async function serveViewerPage(ctx: ViewerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  send(req, res, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': VIEWER_PAGE_CSP,
    },
    body: await readFile(join(ctx.webReal, 'index.html')),
  });
}

async function serveStatic(
  ctx: ViewerContext,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  const notFound = jsonError(404, 'Not found');
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return send(req, res, notFound);
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return send(req, res, notFound);
  const segments = decoded.split('/').filter((segment) => segment !== '');
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment.startsWith('.'))) {
    return send(req, res, notFound);
  }

  let real: string;
  try {
    real = await realpath(join(ctx.webReal, ...segments));
  } catch {
    return send(req, res, notFound);
  }
  if (!real.startsWith(ctx.webReal + sep)) return send(req, res, notFound);
  const info = await stat(real);
  if (!info.isFile()) return send(req, res, notFound);

  res.writeHead(200, {
    'Content-Type': STATIC_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': String(info.size),
    'Cache-Control': segments[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  sendFile(real, res);
}

async function route(
  ctx: ViewerContext,
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  for (const [name, value] of Object.entries(COMMON_HEADERS)) res.setHeader(name, value);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(req, res, jsonError(405, 'Method not allowed', { Allow: 'GET, HEAD' }));
  }

  const host = (req.headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
    return send(req, res, jsonError(403, 'Forbidden host'));
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const { pathname, searchParams } = url;
  switch (pathname) {
    case '/api/info':
      return send(req, res, json(200, { label: ctx.label, kind: ctx.kind }));
    case '/api/index':
      return send(req, res, json(200, await confineScan(ctx.rootReal, await scanWiki(ctx.rootReal)), { 'Cache-Control': 'no-store' }));
    case '/api/page':
      return send(req, res, await pageReply(ctx, searchParams.get('path')));
    case '/api/stat': {
      const wikiPath = searchParams.get('path');
      if (wikiPath === null) return send(req, res, jsonError(400, 'Missing path'));
      const real = await resolveInsideWiki(ctx.rootReal, wikiPath);
      const kind = real === null ? 'missing' : await fileKind(real);
      return send(req, res, json(200, { kind }, { 'Cache-Control': 'no-store' }));
    }
    case '/api/asset':
      return serveAsset(ctx, req, res, searchParams.get('path'));
    case '/api/search': {
      const query = searchParams.get('q');
      if (query === null) return send(req, res, jsonError(400, 'Missing q'));
      const hits = await searchWiki(ctx.rootReal, query);
      return send(req, res, json(200, { hits }, { 'Cache-Control': 'no-store' }));
    }
    default:
      if (pathname === '/' || pathname.startsWith('/p/')) return serveViewerPage(ctx, req, res);
      return serveStatic(ctx, req, res, pathname);
  }
}

function listen(server: ReturnType<typeof createServer>, port: number): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const onError = (error: unknown) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      resolvePort(typeof address === 'object' && address !== null ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startWikiViewer(opts: WikiViewerOptions): Promise<WikiViewer> {
  const rootReal = await realpath(opts.rootDir);
  const scan = await scanWiki(rootReal);
  try {
    await stat(join(opts.webDir, 'index.html'));
  } catch {
    throw new Error(`The viewer page is missing: ${join(opts.webDir, 'index.html')}. Run \`npm run build\`.`);
  }
  const ctx: ViewerContext = {
    rootReal,
    webReal: await realpath(opts.webDir),
    label: basename(rootReal),
    kind: scan.kind,
  };

  let boundPort = 0;
  const server = createServer((req, res) => {
    route(ctx, req, res, boundPort).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(req, res, jsonError(500, errorMessage(error)));
    });
  });

  if (opts.port !== undefined) {
    try {
      boundPort = await listen(server, opts.port);
    } catch (error) {
      if (isErrnoCode(error, 'EADDRINUSE')) throw new Error(`Port ${opts.port} is in use.`);
      throw error;
    }
  } else {
    try {
      boundPort = await listen(server, DEFAULT_VIEWER_PORT);
    } catch (error) {
      if (!isErrnoCode(error, 'EADDRINUSE')) throw error;
      boundPort = await listen(server, 0);
    }
  }

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    rootDir: rootReal,
    kind: scan.kind,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  };
}
