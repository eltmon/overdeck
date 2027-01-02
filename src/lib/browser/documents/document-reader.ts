// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/document-preview/doc-preview-file-reader.ts @ e11a9dfb860
// upstream: src/main/browser/document-preview/doc-preview-protocol.ts @ e11a9dfb860
//
// PAN-6052 (browser epic PAN-6035, pillar P16, PRD D-12): reads the files a document page asks
// for. Ported: the content-type table (`DOC_PREVIEW_CONTENT_TYPES` with the font and media
// types), the segment check, the canonical containment rule ("canonicalization failure must not
// fall back to lexical containment"), the 413 for an oversized whole read, the CSP and
// `firstMediaRead` (doc-preview-protocol.ts).
// Adaptations: local disk only (Orca's runtime-environment, chunked remote and terminal-artifact
// reads are dropped); dot-prefixed segments are refused; whole-file responses are capped at
// 50 MiB; audio and video are answered with one range per response, at most 8 MiB (206); the
// CSP adds `blob:` for images and media, `media-src`, `form-action`, `base-uri` and the sandbox
// (PRD D-12). Async fs only.
import { open, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { isInsideDocumentRoot, isUnsafeDocumentSegment } from './document-grants.js';

/** Every document response carries it (PRD D-12). */
export const DOCUMENT_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  // PAN-8319: without `allow-forms` Chromium fires no `submit`, so a list or a quiz with a form looks broken. `form-action` keeps the form here.
  'sandbox allow-scripts allow-same-origin allow-modals allow-forms',
].join('; ');

/** Largest file sent whole. */
export const DOCUMENT_MAX_WHOLE_BYTES = 50 * 1024 * 1024;
/** Largest range one media response sends. */
export const DOCUMENT_MAX_RANGE_BYTES = 8 * 1024 * 1024;

const FONT_FILE_MIME_TYPES: Record<string, string> = {
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const MEDIA_FILE_MIME_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

const DOCUMENT_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  ...FONT_FILE_MIME_TYPES,
  ...MEDIA_FILE_MIME_TYPES,
};

export function documentContentType(relativePath: string): string {
  return DOCUMENT_CONTENT_TYPES[extname(relativePath).toLowerCase()] ?? 'application/octet-stream';
}

const isMediaPath = (path: string) => MEDIA_FILE_MIME_TYPES[extname(path).toLowerCase()] !== undefined;

/**
 * The bytes a media response sends: the requested single range, at most
 * {@link DOCUMENT_MAX_RANGE_BYTES}; one byte for HEAD or a range only the file's size can tell
 * (Orca `firstMediaRead`).
 */
export function firstMediaRead(range: string | null, method: string): { readonly offset: number; readonly length: number } {
  const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? 'bytes=0-');
  const start = Number(match?.[1]);
  const end = match?.[2] ? Number(match[2]) : Number.MAX_SAFE_INTEGER;
  if (method === 'HEAD' || !Number.isSafeInteger(start) || end < start) return { offset: 0, length: 1 };
  return { offset: start, length: Math.min(DOCUMENT_MAX_RANGE_BYTES, end - start + 1) };
}

export type DocumentReadOutcome =
  | {
      readonly ok: true;
      readonly status: 200 | 206;
      readonly body: Buffer;
      readonly contentType: string;
      readonly headers: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 413 | 416;
      /** `refused`: an unsafe path or one outside the root; `missing`: no such file. */
      readonly reason: 'missing' | 'refused' | 'too_large' | 'range';
      readonly message: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

const notFound: DocumentReadOutcome = { ok: false, status: 404, reason: 'missing', message: 'Not found' };
const refused: DocumentReadOutcome = { ok: false, status: 404, reason: 'refused', message: 'Not found' };

/** The real path of `relativePath` under `root`: `refused` when it is unsafe or escapes the root, `missing` when absent. */
async function resolveInside(root: string, relativePath: string): Promise<string | 'refused' | 'missing'> {
  const segments = relativePath.split('/').filter((segment, index, all) => !(segment === '' && index === all.length - 1));
  if (segments.length === 0 || segments.some(isUnsafeDocumentSegment)) return 'refused';
  try {
    // Canonicalization failure must not fall back to lexical containment.
    const [realRoot, real] = await Promise.all([realpath(root), realpath(join(root, ...segments))]);
    return isInsideDocumentRoot(realRoot, real) ? real : 'refused';
  } catch {
    return 'missing';
  }
}

async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Reads `relativePath` (decoded, `/`-separated) under the grant root `root` for one request.
 * Media files are answered by range (206); other files whole (200), or 413 past 50 MiB.
 */
export async function readDocumentFile(
  root: string,
  relativePath: string,
  request: { readonly method: string; readonly range: string | null },
): Promise<DocumentReadOutcome> {
  const path = await resolveInside(root, relativePath);
  if (path === 'refused') return refused;
  if (path === 'missing') return notFound;
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return notFound;
  const contentType = documentContentType(path);
  if (isMediaPath(path)) {
    const { offset, length } = firstMediaRead(request.range, request.method);
    if (info.size === 0 || offset >= info.size) {
      return { ok: false, status: 416, reason: 'range', message: 'Range not satisfiable', headers: { 'Content-Range': `bytes */${info.size}` } };
    }
    const end = Math.min(info.size, offset + length) - 1;
    const body = request.method === 'HEAD' ? Buffer.alloc(0) : await readRange(path, offset, end - offset + 1);
    return {
      ok: true,
      status: 206,
      body,
      contentType,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${offset}-${end}/${info.size}` },
    };
  }
  if (info.size > DOCUMENT_MAX_WHOLE_BYTES) {
    return { ok: false, status: 413, reason: 'too_large', message: 'This file is too large to show (more than 50 MiB).' };
  }
  const body = request.method === 'HEAD' ? Buffer.alloc(0) : await readRange(path, 0, info.size);
  return { ok: true, status: 200, body, contentType, headers: {} };
}
