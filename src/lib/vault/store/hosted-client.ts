/**
 * HTTP client of the vault service on overdeck.ai (PAN-4297 WI-5): one method per route of hosted-wire.ts.
 *
 * The device token goes to one address only: `https://vault.overdeck.ai`, or `OVERDECK_VAULT_URL` for tests.
 * A backend string never names a host, a redirect is an error, and no thrown error holds the token.
 * A lost connection, a 5xx and `rate_limited` are a VaultOfflineError, a refusal is a VaultRefusedError.
 * No request is sent twice here: whether that is safe depends on the request, so the store decides it.
 */
import { DEFAULT_ACCOUNT_BASE_URL, describeError, resolveBaseUrl } from '../../account/client.js';
import type { AccountRecord } from '../../account/store.js';
import { withRequestLimit } from '../../time-limit.js';
import {
  HOSTED_OBJECT_PATH,
  OBJECT_MAX_BYTES,
  REF_VALUE_MAX_BYTES,
  type HostedBatchCommitted,
  type HostedBatchRequest,
  type HostedErrorCode,
  type HostedRefsPage,
  type HostedVaultInfo,
} from './hosted-wire.js';
import { refusal } from './refusals.js';
import { VaultOfflineError, VaultRefusedError } from './types.js';

export const DEFAULT_VAULT_BASE_URL = 'https://vault.overdeck.ai';

/** Time for a request without its data; the data gets a second per 64 KiB more. */
const BASE_TIMEOUT_MS = 30_000;
const SLOWEST_BYTES_PER_MS = (64 * 1024) / 1000;

type Body = string | Uint8Array;

interface Answer {
  status: number;
  headers: Headers;
  bytes: Buffer;
}

/** The fields of an error answer; which ones are there depends on `error`. */
interface ErrorBody {
  error?: HostedErrorCode;
  max?: number;
  capBytes?: number;
  usedBytes?: number;
}

function vaultBaseUrl(account: AccountRecord, env: NodeJS.ProcessEnv): string {
  const override = env.OVERDECK_VAULT_URL;
  if (override) {
    try {
      return resolveBaseUrl(override, env);
    } catch {
      throw new Error(`Invalid vault service URL: ${override}`);
    }
  }
  if (account.baseUrl !== DEFAULT_ACCOUNT_BASE_URL) {
    throw new VaultRefusedError('signed-out', `This computer is signed in at ${account.baseUrl}, not at overdeck.ai, so its sign-in is not sent to the vault. Run: pan account login`);
  }
  return DEFAULT_VAULT_BASE_URL;
}

function parseJson<T>(bytes: Buffer): T | null {
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function failureOf({ status, headers, bytes }: Answer): Error {
  const body = parseJson<ErrorBody>(bytes) ?? {};
  switch (body.error) {
    case 'invalid_token':
    case 'device_revoked':
    case 'account_deleted':
      return refusal({ code: 'signed-out' });
    case 'grant_expired':
      return refusal({ code: 'access-ended' });
    case 'machine_limit':
      return refusal({ code: 'machine-limit', max: body.max ?? 0 });
    case 'quota_exceeded':
      return refusal({ code: 'quota', usedBytes: body.usedBytes ?? 0, capBytes: body.capBytes ?? 0 });
    case 'ref_limit':
      return refusal({ code: 'ref-limit' });
    case 'object_too_large':
      return refusal({ code: 'object-too-large', maxBytes: OBJECT_MAX_BYTES });
    case 'ref_too_large':
      return refusal({ code: 'object-too-large', maxBytes: REF_VALUE_MAX_BYTES });
    case 'request_budget':
      return refusal({ code: 'request-limit', retryAfterS: Number(headers.get('Retry-After')) || 3600 });
  }
  const text = `vault.overdeck.ai answered HTTP ${status}${body.error ? ` (${body.error})` : ''}`;
  // Nothing was written, and the same request can succeed later.
  const passes = status >= 500 || status === 429 || body.error === 'batch_expired' || body.error === 'upload_expired';
  return passes ? new VaultOfflineError(text) : new Error(text);
}

export class HostedVaultClient {
  constructor(
    /** Null when this computer is signed out: then every request is refused here. */
    private readonly account: AccountRecord | null,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  /** `limitMs`: the time for the whole request, for a caller that does not need the answer. */
  async info(limitMs?: number): Promise<HostedVaultInfo> {
    return this.json(await this.send('GET', '/v1/vault', undefined, [], limitMs));
  }

  async pull(since: number, vaultId: string | null): Promise<HostedRefsPage> {
    return this.json(await this.send('GET', `/v1/refs?since=${since}${vaultId === null ? '' : `&vault=${encodeURIComponent(vaultId)}`}`));
  }

  /** Null for a staged part. */
  async sendBatch(batch: HostedBatchRequest): Promise<HostedBatchCommitted | 'conflict' | null> {
    const answer = await this.send('POST', '/v1/refs/batch', JSON.stringify(batch), [412]);
    if (answer.status === 412) return 'conflict';
    return answer.status === 202 ? null : this.json(answer);
  }

  async getObject(id: string): Promise<Uint8Array | null> {
    const answer = await this.send('GET', HOSTED_OBJECT_PATH + id, undefined, [404]);
    return answer.status === 404 ? null : answer.bytes;
  }

  async hasObject(id: string): Promise<boolean> {
    return (await this.send('HEAD', HOSTED_OBJECT_PATH + id, undefined, [404])).status !== 404;
  }

  /** `expired` when the upload took too long; nothing was stored then. */
  async putObject(id: string, bytes: Uint8Array): Promise<'stored' | 'expired'> {
    return (await this.send('PUT', HOSTED_OBJECT_PATH + id, bytes, [409])).status === 409 ? 'expired' : 'stored';
  }

  async getKeywrap(): Promise<Uint8Array | null> {
    const answer = await this.send('GET', '/v1/keywrap', undefined, [404]);
    return answer.status === 404 ? null : answer.bytes;
  }

  /** Deletes the keywrap when `bytes` is null. */
  async setKeywrap(bytes: Uint8Array | null): Promise<void> {
    await (bytes === null ? this.send('DELETE', '/v1/keywrap') : this.send('PUT', '/v1/keywrap', bytes));
  }

  private json<T>(answer: Answer): T {
    const body = parseJson<T>(answer.bytes);
    // The sign-in page of a hotel network answers 200 with HTML.
    if (body === null) throw new VaultOfflineError('vault.overdeck.ai gave an answer that is not its own');
    return body;
  }

  /** `expected`: the statuses besides 2xx that the caller handles. */
  private async send(method: string, path: string, body?: Body, expected: readonly number[] = [], limitMs?: number): Promise<Answer> {
    if (this.account === null) throw refusal({ code: 'signed-out' });
    const baseUrl = vaultBaseUrl(this.account, this.env);
    const token = this.account.accessToken;
    const endsAt = limitMs === undefined ? null : Date.now() + limitMs;
    const timeFor = (bytes: number): number => (endsAt === null ? BASE_TIMEOUT_MS + bytes / SLOWEST_BYTES_PER_MS : endsAt - Date.now());
    // One signal for the request and its answer, whose time limits differ.
    const request = new AbortController();
    const cancelWith = (limit: AbortSignal): void => limit.addEventListener('abort', () => request.abort(limit.reason));
    let answer: Answer;
    try {
      const res = await withRequestLimit(`${method} ${path}`, timeFor(body?.length ?? 0), (limit) => {
        cancelWith(limit);
        return this.doFetch(baseUrl + path, {
          method,
          headers: { Authorization: `Bearer ${token}` },
          ...(body === undefined ? {} : { body: body as BodyInit }),
          redirect: 'error',
          signal: request.signal,
        });
      });
      const bytes = await withRequestLimit(`The answer to ${method} ${path}`, timeFor(Number(res.headers.get('Content-Length') ?? 0)), (limit) => {
        cancelWith(limit);
        return res.arrayBuffer();
      });
      answer = { status: res.status, headers: res.headers, bytes: Buffer.from(bytes) };
    } catch (error) {
      // Without the cause, which can hold the header.
      throw new VaultOfflineError(describeError(error, [token]));
    }
    if ((answer.status >= 200 && answer.status < 300) || expected.includes(answer.status)) return answer;
    throw failureOf(answer);
  }
}
