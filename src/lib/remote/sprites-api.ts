/**
 * Sprites API client (PAN-5838 WI-4, D-5).
 *
 * One door for every call to the Fly Sprites API (`https://api.sprites.dev/v1`).
 * HTTP calls send `Authorization: Bearer <token>`; on a 401/403 the client asks
 * its {@link SpriteTokenSource} for another token once and retries, and a second
 * rejection throws {@link SpritesApiError} with that status.
 *
 * Exec runs over the WebSocket exec API: `wss://<host>/v1/sprites/<name>/exec?cmd=<arg>&…&stdin=false`.
 * Server binary frames are `[stream byte][payload]`: 1 stdout, 2 stderr, 3 exit
 * with the exit code in `payload[0]`; text frames are JSON notices and are
 * ignored. The framing is re-implemented from the published protocol, verified
 * live by the WI-1 spike (`.pan/notes/pan-5838-sprites-spike.md`).
 *
 * `putService` registers a Service and reads its NDJSON event stream until the
 * Service reports `started` (or `complete`, or the stream ends); an `error`
 * event rejects. It stops reading there because the spike never saw that stream
 * end by itself.
 *
 * `onLifecycle` is the seam for Sprite cost events (#5896): it fires after a
 * successful create and delete, and an error it throws is logged, never
 * rethrown. Imports only Node built-ins, `ws`, `./sprites-token.js` and config
 * types.
 */

import WebSocket from 'ws';

import type { RemoteConfig } from '../config.js';
import { DEFAULT_SPRITES_API_URL, resolveSpriteTokenSource, type SpriteTokenSource } from './sprites-token.js';
import { networkFetch } from '../network/outbound.js';

export interface SpriteInfo {
  id: string;
  name: string;
  organization: string;
  url: string;
  status: string;
}

/** Same shape as `FlyExecResult`, so the exec adapter can stand in for `FlyApiClient.execCommand`. */
export interface SpriteExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
}

export class SpritesApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'SpritesApiError';
  }
}

/** A 401 or 403 from the Sprites API. */
export function isSpritesAuthError(error: unknown): error is SpritesApiError {
  return error instanceof SpritesApiError && (error.statusCode === 401 || error.statusCode === 403);
}

export interface SpriteLifecycleAction {
  kind: 'created' | 'destroyed';
  org: string;
  spriteId: string;
  name: string;
  at: number;
}

export interface SpritesApiClientOptions {
  /** API origin, default `https://api.sprites.dev`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** The `ws` WebSocket class (it can send an Authorization header on the upgrade). */
  webSocket?: typeof WebSocket;
  onLifecycle?: (action: SpriteLifecycleAction) => void;
  /** Deadline for one HTTP request, default 30 s. */
  requestTimeoutMs?: number;
}

export interface ServiceBody {
  cmd: string;
  args: string[];
  needs: string[];
  http_port?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/**
 * The exec command travels in the WebSocket URL's query string. A live probe
 * passed a 35 KB query and got 414 at 70 KB (spike run 5), so longer commands
 * are refused here with a clear message instead of an opaque 414.
 */
export const MAX_EXEC_QUERY_BYTES = 32 * 1024;
const SERVICE_START_TIMEOUT_MS = 60_000;

const STREAM_STDOUT = 1;
const STREAM_STDERR = 2;
const STREAM_EXIT = 3;

function toSpriteInfo(body: unknown): SpriteInfo {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return { id: text(b.id), name: text(b.name), organization: text(b.organization), url: text(b.url), status: text(b.status) };
}

/** The API's own error text, cut short. */
async function errorText(response: Response): Promise<string> {
  const raw = await response.text().catch(() => '');
  try {
    const body = JSON.parse(raw) as { message?: unknown; error?: unknown; code?: unknown };
    const message = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : '';
    if (message) return message.slice(0, 200);
  } catch {
    // not JSON
  }
  return raw.slice(0, 200);
}

export class SpritesApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly onLifecycle?: (action: SpriteLifecycleAction) => void;
  private readonly requestTimeoutMs: number;

  constructor(
    private readonly tokens: SpriteTokenSource,
    options: SpritesApiClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_SPRITES_API_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.WebSocketImpl = options.webSocket ?? WebSocket;
    this.onLifecycle = options.onLifecycle;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /**
   * One HTTP request with the auth retry. Resolves the Response for any status
   * that is not an auth rejection; the caller judges the rest.
   */
  private async send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const attempt = async (token: string): Promise<Response> => {
      const controller = new AbortController();
      const timer = signal ? null : setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        return await networkFetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: signal ?? controller.signal,
        }, { fetchImpl: this.fetchImpl });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new SpritesApiError(`${method} ${path} timed out after ${Math.round(this.requestTimeoutMs / 1000)}s`, 504);
        }
        throw new SpritesApiError(`${method} ${path} failed: ${(error as Error).message}`, 502);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const token = await this.tokens.current();
    let response = await attempt(token);
    if (response.status === 401 || response.status === 403) {
      const next = await this.tokens.refresh?.(token);
      if (next) response = await attempt(next);
    }
    if (response.status === 401 || response.status === 403) {
      throw new SpritesApiError(`${method} ${path} was rejected: ${response.status} ${await errorText(response)}`, response.status);
    }
    return response;
  }

  private async expectOk(response: Response, what: string, ok: number[]): Promise<void> {
    if (!ok.includes(response.status)) {
      throw new SpritesApiError(`${what} failed: ${response.status} ${await errorText(response)}`, response.status);
    }
  }

  private fire(action: SpriteLifecycleAction): void {
    if (!this.onLifecycle) return;
    try {
      this.onLifecycle(action);
    } catch (error) {
      console.warn(`[sprites-api] onLifecycle ${action.kind} hook failed: ${(error as Error).message}`);
    }
  }

  /** `POST /v1/sprites`. With `publicUrl` the Sprite URL needs no Sprites token (D-4). */
  async createSprite(name: string, opts: { publicUrl: boolean }): Promise<SpriteInfo> {
    const response = await this.send('POST', '/v1/sprites', opts.publicUrl ? { name, url_settings: { auth: 'public' } } : { name });
    await this.expectOk(response, `Creating Sprite ${name}`, [200, 201]);
    const info = toSpriteInfo(await response.json());
    this.fire({ kind: 'created', org: info.organization, spriteId: info.id, name: info.name || name, at: Date.now() });
    return info;
  }

  /** `GET /v1/sprites/<name>`. A missing Sprite throws `SpritesApiError` 404. */
  async getSprite(name: string): Promise<SpriteInfo> {
    const response = await this.send('GET', `/v1/sprites/${encodeURIComponent(name)}`);
    await this.expectOk(response, `Reading Sprite ${name}`, [200]);
    return toSpriteInfo(await response.json());
  }

  /**
   * `DELETE /v1/sprites/<name>`. 204 and 404 (already gone) both resolve. `ref`
   * carries the record's identifiers into the `destroyed` lifecycle action.
   */
  async deleteSprite(name: string, ref: { org?: string; spriteId?: string } = {}): Promise<void> {
    const response = await this.send('DELETE', `/v1/sprites/${encodeURIComponent(name)}`);
    await this.expectOk(response, `Deleting Sprite ${name}`, [200, 202, 204, 404]);
    if (response.status !== 404) {
      this.fire({ kind: 'destroyed', org: ref.org ?? '', spriteId: ref.spriteId ?? '', name, at: Date.now() });
    }
  }

  /**
   * `PUT /v1/sprites/<name>/services/<service>`. Resolves once the Service
   * reports `started` or `complete`, or the event stream ends; an `error` event
   * rejects with its `data`.
   */
  async putService(name: string, service: string, body: ServiceBody): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SERVICE_START_TIMEOUT_MS);
    try {
      const response = await this.send(
        'PUT',
        `/v1/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(service)}`,
        body,
        controller.signal,
      );
      await this.expectOk(response, `Registering Service ${service} on Sprite ${name}`, [200, 201]);
      if (!response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event: { type?: unknown; data?: unknown };
          try {
            event = JSON.parse(line) as { type?: unknown; data?: unknown };
          } catch {
            continue;
          }
          if (event.type === 'error') {
            throw new SpritesApiError(
              `Service ${service} on Sprite ${name} failed: ${typeof event.data === 'string' ? event.data.slice(0, 200) : 'error event'}`,
              502,
            );
          }
          if (event.type === 'started' || event.type === 'complete') return;
        }
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new SpritesApiError(`Service ${service} on Sprite ${name} did not start within ${SERVICE_START_TIMEOUT_MS / 1000}s`, 504);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** Run `argv` on the Sprite over the WebSocket exec API, with a deadline of `timeoutSeconds`. */
  async exec(name: string, argv: string[], timeoutSeconds: number): Promise<SpriteExecResult> {
    const token = await this.tokens.current();
    try {
      return await this.execOnce(name, argv, timeoutSeconds, token);
    } catch (error) {
      if (!isSpritesAuthError(error)) throw error;
      const next = await this.tokens.refresh?.(token);
      if (!next) throw error;
      return this.execOnce(name, argv, timeoutSeconds, next);
    }
  }

  private execOnce(name: string, argv: string[], timeoutSeconds: number, token: string): Promise<SpriteExecResult> {
    const wsBase = this.baseUrl.replace(/^http/, 'ws');
    const query = [...argv.map((arg) => `cmd=${encodeURIComponent(arg)}`), 'stdin=false'].join('&');
    const url = `${wsBase}/v1/sprites/${encodeURIComponent(name)}/exec?${query}`;
    if (query.length > MAX_EXEC_QUERY_BYTES) {
      return Promise.reject(new SpritesApiError(
        `exec command for Sprite ${name} is ${query.length} bytes once URL-encoded; the Sprites exec URL takes at most ${MAX_EXEC_QUERY_BYTES}`,
        413,
      ));
    }

    return new Promise<SpriteExecResult>((resolve, reject) => {
      const socket = new this.WebSocketImpl(url, { headers: { authorization: `Bearer ${token}` } });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);

      const finish = (outcome: { result: SpriteExecResult } | { error: SpritesApiError }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on('error', () => undefined);
        socket.terminate();
        if ('result' in outcome) resolve(outcome.result);
        else reject(outcome.error);
      };

      controller.signal.addEventListener('abort', () => {
        finish({ error: new SpritesApiError(`exec timed out after ${timeoutSeconds}s`, 504) });
      });

      socket.on('unexpected-response', (_request, response) => {
        const status = response.statusCode ?? 502;
        response.resume();
        finish({ error: new SpritesApiError(`exec on Sprite ${name} was refused: ${status}`, status) });
      });

      socket.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (frame.length === 0) return;
        const payload = frame.subarray(1);
        switch (frame[0]) {
          case STREAM_STDOUT:
            stdout.push(Buffer.from(payload));
            break;
          case STREAM_STDERR:
            stderr.push(Buffer.from(payload));
            break;
          case STREAM_EXIT:
            finish({
              result: {
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
                exit_code: payload.length > 0 ? payload[0]! : 0,
              },
            });
            break;
          default:
            break;
        }
      });

      socket.on('close', () => {
        finish({ error: new SpritesApiError(`exec on Sprite ${name} closed without an exit code`, 502) });
      });

      socket.on('error', (error) => {
        finish({ error: new SpritesApiError(`exec on Sprite ${name} failed: ${error.message}`, 502) });
      });
    });
  }

  /** The exec adapter (Glossary): `Pick<FlyApiClient, 'execCommand'>` for a Sprite, so `ensureFlyProject` runs unchanged. */
  execAdapter(): { execCommand(app: string, spriteName: string, cmd: string[], timeoutSeconds: number): Promise<SpriteExecResult> } {
    return {
      execCommand: (_app, spriteName, cmd, timeoutSeconds) => this.exec(spriteName, cmd, timeoutSeconds),
    };
  }
}

/** A client for `remote`'s `[remote.sprites]` settings and token source. Throws `SpriteTokenError` without a token source. */
export async function createSpritesApiClient(
  remote: RemoteConfig | undefined,
  options: Omit<SpritesApiClientOptions, 'baseUrl'> = {},
): Promise<SpritesApiClient> {
  const tokens = await resolveSpriteTokenSource(remote);
  return new SpritesApiClient(tokens, { ...options, baseUrl: remote?.sprites?.api_url });
}
