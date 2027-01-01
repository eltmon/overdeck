/**
 * One file that a machine sent to a Google Chat space, kept for 7 days behind a link (PAN-8329 WI-1). Web APIs only.
 *
 * It is a kind of object of the class IntegrationInstall, picked by the provider header, so it needs no migration and
 * a rollback of the Worker stays possible (D-6). Its id is `newUniqueId()`: Cloudflare refuses a made-up id before any
 * object exists.
 *
 * The object never stores the key. The name and each piece are AES-256-GCM under the file's own key, which stands only
 * in the link, so Cloudflare's restore history holds nothing readable after the end (D-2). The associated data names
 * the piece, so that pieces cannot change places. Size and end are stored in the clear.
 *
 * Calls, all POST and only from this Worker; the key is a header and never part of the address:
 * - `open` with `{ name, size, expiresAt }`, once.
 * - `piece?n=<index>&last=<0|1>` with the bytes, in order, each once.
 * - `page` answers `{ name, size, expiresAt }`, `file` the bytes; both only for a complete file before its end.
 * - `delete` needs no key: the connection that sent the file knows only its id.
 *
 * Every "no" of `page` and `file` is the same 404. Logs carry outcome codes only.
 */
import { CHAT_FILE_LIMITS, chatFileRef } from '../../../../packages/contracts/src/chat-files.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_PROVIDER } from '../env.ts';
import { json } from '../http.ts';
import { readCapped } from '../inbox-intake.ts';
import { logFrame } from '../log.ts';
import { base64UrlToBytes } from '../push/jwt.ts';
import { BadRequest, readBody } from './install-base.ts';

/** How long the people of a space can load a file. */
export const SHARED_FILE_KEPT_MS = 7 * 24 * 3_600_000;
export const SHARED_FILE_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS shared_file (
    id INTEGER PRIMARY KEY CHECK (id = 1), meta BLOB NOT NULL, size INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, complete INTEGER NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS shared_file_pieces (n INTEGER PRIMARY KEY, body BLOB NOT NULL)',
];

/** The `X-Connect-Provider` of a shared file. */
export const GOOGLE_CHAT_SHARED_FILE = 'google-chat-shared-file';
export const SHARED_FILE_ID_RE = /^[0-9a-f]{64}$/;
/** 32 bytes as base64url. */
export const SHARED_FILE_KEY_RE = /^[0-9A-Za-z_-]{43}$/;
export const HDR_SHARED_FILE_KEY = 'X-Shared-File-Key';
/** The name of the file, percent-encoded, on the answer of `file`. */
export const HDR_SHARED_FILE_NAME = 'X-Shared-File-Name';

const PIECE_BYTES = INTEGRATION_CHAT_LIMITS.uploadPieceBytes;
const IV_BYTES = 12;
/** What encryption adds to a piece: the IV and the tag. */
const SEAL_BYTES = IV_BYTES + 16;

export type SharedFileCall = 'open' | 'piece' | 'page' | 'file' | 'delete';

/** The link that a card carries. `filesBase` is `filesBaseUrl(env)`. */
export function sharedFileUrl(filesBase: string, id: string, key: string): string {
  return `${filesBase}/f/${id}/${key}`;
}

/** `812 bytes`, `24 KB`, `2.4 MB`; the units of the 5 MB limit. */
export function sizeText(bytes: number): string {
  if (bytes < 1_024) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  const kb = Math.round(bytes / 1_024);
  return kb < 1_024 ? `${kb} KB` : `${(bytes / 1_048_576).toFixed(1).replace(/\.0$/, '')} MB`;
}

interface FileRow extends Record<string, SqlStorageValue> {
  meta: ArrayBuffer;
  size: number;
  expires_at: number;
  complete: number;
}

/** One call of a file's object. `query` must not hold the key. */
export function callSharedFile(env: Env, id: DurableObjectId, call: SharedFileCall, options: { key?: string; query?: string; body?: BodyInit } = {}): Promise<Response> {
  return env.INSTALLS.get(id).fetch(`https://install/${call}${options.query ?? ''}`, {
    method: 'POST',
    headers: { [HDR_PROVIDER]: GOOGLE_CHAT_SHARED_FILE, ...(options.key === undefined ? {} : { [HDR_SHARED_FILE_KEY]: options.key }) },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

/**
 * Deletes the file of this object; `installAlarm` (install-alarm.ts) runs it. An alarm does not say which kind of object
 * it belongs to, and this would wipe a connection of Slack or Google Chat, so an object without the table is left alone.
 * Answers whether the object was a shared file.
 */
export async function endSharedFile(ctx: DurableObjectState): Promise<boolean> {
  const sql = ctx.storage.sql;
  if (sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shared_file'").toArray().length === 0) return false;
  await ctx.storage.deleteAll();
  // The object can live on, and its next call expects the tables.
  for (const statement of SHARED_FILE_SCHEMA) sql.exec(statement);
  return true;
}

export class GoogleChatSharedFileHost {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly deps: Deps,
  ) {
    for (const statement of SHARED_FILE_SCHEMA) ctx.storage.sql.exec(statement);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(req.url);
    try {
      if (pathname === '/delete') {
        await endSharedFile(this.ctx);
        return json({ ok: true });
      }
      const key = await keyOf(req.headers.get(HDR_SHARED_FILE_KEY));
      switch (pathname) {
        case '/open': return await this.open(key, await readBody(req));
        case '/piece': return await this.piece(key, searchParams, req);
        case '/page': {
          const file = await this.readable(key);
          return file === null ? gone() : json(file);
        }
        case '/file': return await this.file(key);
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame('google-chat-shared-file', null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  private async open(key: CryptoKey, body: Record<string, unknown>): Promise<Response> {
    const { size, expiresAt } = body;
    // Half a character pair can stand in a JSON text, but not in the address of a download.
    const name = chatFileRef({ name: body['name'], type: null, ref: null }).name?.replace(/\p{Cs}/gu, '\ufffd');
    if (name === undefined || !isWhole(size) || size < 1 || size > CHAT_FILE_LIMITS.fileBytes || !isWhole(expiresAt) || expiresAt <= this.deps.now()) throw new BadRequest();
    const meta = await this.seal(key, 'meta', new TextEncoder().encode(JSON.stringify({ name })));
    // No await from here on, so the row and its alarm are stored together.
    if (this.row() !== null) return refused();
    this.ctx.storage.sql.exec('INSERT INTO shared_file (id, meta, size, expires_at, complete) VALUES (1, ?, ?, ?, 0)', meta, size, expiresAt);
    await this.ctx.storage.setAlarm(expiresAt);
    return json({ ok: true });
  }

  private async piece(key: CryptoKey, query: URLSearchParams, req: Request): Promise<Response> {
    const n = Number(query.get('n') ?? NaN);
    const last = query.get('last') === '1';
    const read = await readCapped(req, PIECE_BYTES);
    if (!isWhole(n) || !read.ok || read.body.length === 0) throw new BadRequest();
    if ((await this.nameOf(this.row(), key)) === null) return refused();
    const body = await this.seal(key, `piece:${n}`, read.body);
    // Asked after the last await, so that two calls at once cannot both pass.
    const row = this.current();
    const stored = this.ctx.storage.sql.exec<{ count: number; bytes: number }>('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM shared_file_pieces').toArray()[0]!;
    if (row === null || row.complete === 1 || n !== stored.count) return refused();
    const total = stored.bytes - stored.count * SEAL_BYTES + read.body.length;
    if (last ? total !== row.size : total >= row.size) return refused();
    this.ctx.storage.sql.exec('INSERT INTO shared_file_pieces (n, body) VALUES (?, ?)', n, body);
    if (last) this.ctx.storage.sql.exec('UPDATE shared_file SET complete = 1');
    return json({ ok: true });
  }

  /** The whole file at once: it has at most 5 MB, and a damaged piece must not end a download that has begun. */
  private async file(key: CryptoKey): Promise<Response> {
    const file = await this.readable(key);
    if (file === null) return gone();
    const bytes = new Uint8Array(file.size);
    let at = 0;
    for (let n = 0; at < file.size; n++) {
      const stored = this.ctx.storage.sql.exec<{ body: ArrayBuffer }>('SELECT body FROM shared_file_pieces WHERE n = ?', n).toArray()[0];
      // The file can end while it is read.
      const piece = stored === undefined ? null : await unseal(key, `piece:${n}`, stored.body);
      if (piece === null || piece.length === 0 || at + piece.length > file.size) return gone();
      bytes.set(piece, at);
      at += piece.length;
    }
    return new Response(bytes, { headers: { 'Content-Length': String(file.size), [HDR_SHARED_FILE_NAME]: encodeURIComponent(file.name) } });
  }

  /** What the page shows; null for another key, an incomplete file and one that has ended. */
  private async readable(key: CryptoKey): Promise<{ name: string; size: number; expiresAt: number } | null> {
    const row = this.current();
    if (row === null || row.complete !== 1) return null;
    const name = await this.nameOf(row, key);
    return name === null ? null : { name, size: row.size, expiresAt: row.expires_at };
  }

  private row(): FileRow | null {
    return this.ctx.storage.sql.exec<FileRow>('SELECT * FROM shared_file WHERE id = 1').toArray()[0] ?? null;
  }

  /** The row before its end. An alarm can be late, so every use asks the clock. */
  private current(): FileRow | null {
    const row = this.row();
    return row !== null && this.deps.now() < row.expires_at ? row : null;
  }

  /** The name, which only the right key opens. */
  private async nameOf(row: FileRow | null, key: CryptoKey): Promise<string | null> {
    const meta = row === null ? null : await unseal(key, 'meta', row.meta);
    return meta === null ? null : (JSON.parse(new TextDecoder().decode(meta)) as { name: string }).name;
  }

  /** `iv || ciphertext`, bound to its place in the file. */
  private async seal(key: CryptoKey, place: string, plain: Uint8Array): Promise<ArrayBuffer> {
    const iv = this.deps.randomBytes(IV_BYTES);
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(place) }, key, plain);
    const out = new Uint8Array(IV_BYTES + sealed.byteLength);
    out.set(iv);
    out.set(new Uint8Array(sealed), IV_BYTES);
    return out.buffer;
  }
}

async function unseal(key: CryptoKey, place: string, stored: ArrayBuffer): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(stored);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: new TextEncoder().encode(place) }, key, bytes.subarray(IV_BYTES),
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

async function keyOf(text: string | null): Promise<CryptoKey> {
  if (text === null || !SHARED_FILE_KEY_RE.test(text)) throw new BadRequest();
  return crypto.subtle.importKey('raw', base64UrlToBytes(text), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function isWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const gone = (): Response => json({ error: 'gone' }, 404);
const refused = (): Response => json({ error: 'refused' }, 409);
