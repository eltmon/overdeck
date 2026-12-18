/**
 * Integration access tokens, held in memory only and renewed through the directory
 * (PAN-6146 WI-3, FR-2, Epic AC-8, D-14).
 *
 * The connect Worker keeps each install's OAuth tokens; only the install's target machine may fetch
 * an access token, sealed to its machine key. This client caches each token in memory, keyed
 * `<provider>:<workspaceId>`, and reuses it while `now < expiresAt - TOKEN_RENEW_MARGIN_MS`. One
 * request per key is in flight at a time. `welcome` and `integration-changed` clear the cache.
 * `withToken` retries its call once with a forced refresh when the provider answers 401
 * (`ProviderUnauthorizedError`); a second 401 propagates. The machine never calls a provider's OAuth
 * endpoints: renewal is always the directory's `integration-token` frame.
 *
 * No token value reaches a log line, an error message or a file (D-15).
 */
import type { IntegrationProvider } from '@overdeck/contracts';
import type { MachineKeyPair } from '../../../lib/anywhere/machine-key.js';
import { openSealed } from '../../../lib/anywhere/sealed-box.js';
import { IntegrationRequestError, requestIntegration, type IntegrationDirectoryPort } from './integration-requests.js';

export const TOKEN_RENEW_MARGIN_MS = 300_000;
const MALFORMED_TOKEN_MESSAGE = 'The overdeck.ai directory sent an access token this machine cannot read';

export interface IntegrationAccessToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly appUserId: string;
}

/** Thrown by a `withToken` call when the provider answered 401 for the token it was given. */
export class ProviderUnauthorizedError extends Error {
  constructor(message = 'The provider refused the integration access token') {
    super(message);
    this.name = 'ProviderUnauthorizedError';
  }
}

export interface IntegrationTokensDeps {
  readonly directory: IntegrationDirectoryPort;
  keyPair(): Promise<MachineKeyPair>;
  now(): number;
  readonly request?: typeof requestIntegration;
}

function tokenOf(plaintext: Buffer | null): IntegrationAccessToken | null {
  if (plaintext === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(plaintext.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { accessToken, expiresAt, appUserId } = value as Record<string, unknown>;
  if (typeof accessToken !== 'string' || accessToken.length === 0) return null;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  if (typeof appUserId !== 'string') return null;
  return { accessToken, expiresAt, appUserId };
}

export class IntegrationTokens {
  private readonly cache = new Map<string, IntegrationAccessToken>();
  private readonly inflight = new Map<string, Promise<IntegrationAccessToken>>();
  /** Bumped on every clear, so an answer to a request sent before the clear is not cached. */
  private generation = 0;
  private offs: Array<() => void> = [];
  private readonly request: typeof requestIntegration;

  constructor(private readonly deps: IntegrationTokensDeps) {
    this.request = deps.request ?? requestIntegration;
  }

  /** Subscribes to `welcome` and `integration-changed`, which clear the cache. */
  start(): void {
    if (this.offs.length > 0) return;
    const clear = () => this.clear();
    this.offs.push(this.deps.directory.on('welcome', clear), this.deps.directory.on('integration-changed', clear));
  }

  stop(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.clear();
  }

  get(provider: IntegrationProvider, workspaceId: string, options: { forceRefresh?: boolean } = {}): Promise<IntegrationAccessToken> {
    const key = `${provider}:${workspaceId}`;
    const forceRefresh = options.forceRefresh === true;
    if (!forceRefresh) {
      const cached = this.cache.get(key);
      if (cached && this.deps.now() < cached.expiresAt - TOKEN_RENEW_MARGIN_MS) return Promise.resolve(cached);
      const pending = this.inflight.get(key);
      if (pending) return pending;
    }
    const pending = this.fetch(key, provider, workspaceId, forceRefresh).finally(() => {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
    });
    this.inflight.set(key, pending);
    return pending;
  }

  /** Runs `call` with a token; a `ProviderUnauthorizedError` gets one retry with a forced refresh. */
  async withToken<T>(provider: IntegrationProvider, workspaceId: string, call: (token: IntegrationAccessToken) => Promise<T>): Promise<T> {
    const token = await this.get(provider, workspaceId);
    try {
      return await call(token);
    } catch (error) {
      if (!(error instanceof ProviderUnauthorizedError)) throw error;
      const renewed = await this.get(provider, workspaceId, { forceRefresh: true });
      return call(renewed);
    }
  }

  private clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.inflight.clear();
  }

  private async fetch(key: string, provider: IntegrationProvider, workspaceId: string, forceRefresh: boolean): Promise<IntegrationAccessToken> {
    const generation = this.generation;
    try {
      const answer = await this.request(this.deps.directory, { type: 'integration-token', provider, workspaceId, forceRefresh });
      const token = tokenOf(openSealed(Buffer.from(answer.sealed, 'base64'), await this.deps.keyPair()));
      if (token === null) throw new IntegrationRequestError('malformed_answer', MALFORMED_TOKEN_MESSAGE);
      if (generation === this.generation) this.cache.set(key, token);
      return token;
    } catch (error) {
      this.cache.delete(key);
      throw error;
    }
  }
}

let current: IntegrationTokens | null = null;

export function setIntegrationTokens(v: IntegrationTokens | null): void {
  current = v;
}

export function currentIntegrationTokens(): IntegrationTokens | null {
  return current;
}
