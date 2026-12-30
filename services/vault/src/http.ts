/** Request and response helpers of the vault Worker. */
import type { HostedErrorCode } from '../../../src/lib/vault/store/hosted-wire.ts';

const COMMON_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra } });
}

export function refuse(status: number, error: HostedErrorCode, extra: Record<string, string> = {}): Response {
  return json({ error }, status, extra);
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: COMMON_HEADERS });
}

export function binary(body: Uint8Array | ReadableStream | null, size?: number): Response {
  const length: Record<string, string> = size === undefined ? {} : { 'Content-Length': String(size) };
  return new Response(body as BodyInit | null, { headers: { ...COMMON_HEADERS, 'Content-Type': 'application/octet-stream', ...length } });
}

/** The body, or null when it is larger than `maxBytes`; it stops reading there. */
export async function readBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get('Content-Length') ?? 0) > maxBytes) return null;
  if (req.body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = (req.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** null when `text` is not base64. */
export function decodeBase64(text: string): Uint8Array | null {
  let raw: string;
  try {
    raw = atob(text);
  } catch {
    return null;
  }
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  let raw = '';
  // In pieces, because the arguments of one call are limited.
  for (let at = 0; at < bytes.length; at += 0x8000) raw += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(raw);
}
