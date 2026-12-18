import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, MachineToDirectoryFrame } from '@overdeck/contracts';

import { sealTo } from '../../../../../services/connect/src/seal.ts';
import type { MachineKeyPair } from '../../../../lib/anywhere/machine-key.js';
import { IntegrationRequestError, type IntegrationDirectoryPort } from '../integration-requests.js';
import { IntegrationTokens, ProviderUnauthorizedError, TOKEN_RENEW_MARGIN_MS, type IntegrationAccessToken } from '../integration-tokens.js';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;
const keys: MachineKeyPair = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
sodium.crypto_box_seed_keypair(keys.publicKey, keys.secretKey, Buffer.alloc(32, 7));

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 3_600_000;

type AnyHandler = (frame: DirectoryToMachineFrame) => void;
type TokenRequest = Extract<MachineToDirectoryFrame, { type: 'integration-token' }>;

class FakeDirectory implements IntegrationDirectoryPort {
  readonly sent: MachineToDirectoryFrame[] = [];
  readonly handlers = new Map<string, Set<AnyHandler>>();

  isOnline(): boolean {
    return true;
  }

  send(frame: MachineToDirectoryFrame): boolean {
    this.sent.push(frame);
    return true;
  }

  on<T extends DirectoryToMachineFrame['type']>(type: T, handler: (frame: Extract<DirectoryToMachineFrame, { type: T }>) => void): () => void {
    const set = this.handlers.get(type) ?? new Set<AnyHandler>();
    this.handlers.set(type, set);
    set.add(handler as AnyHandler);
    return () => {
      set.delete(handler as AnyHandler);
    };
  }

  emit(frame: DirectoryToMachineFrame): void {
    for (const handler of [...(this.handlers.get(frame.type) ?? [])]) handler(frame);
  }

  tokenRequests(): TokenRequest[] {
    return this.sent.filter((frame): frame is TokenRequest => frame.type === 'integration-token');
  }

  answerToken(payload: unknown): void {
    const last = this.tokenRequests().at(-1);
    if (!last) throw new Error('no integration-token sent');
    const sealed = Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify(payload)))).toString('base64');
    this.emit({ type: 'integration-token-result', requestId: last.requestId, sealed });
  }
}

/** Lets `get` reach `send`: it awaits nothing before sending, but the answer path awaits keyPair(). */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('IntegrationTokens', () => {
  let directory: FakeDirectory;
  let tokens: IntegrationTokens;
  let now: number;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let consoleLines: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the token client must never call a provider URL');
    });
    consoleLines = [];
    const capture = (...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack ?? ''}` : String(arg))).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    now = NOW;
    directory = new FakeDirectory();
    tokens = new IntegrationTokens({ directory, keyPair: async () => keys, now: () => now });
    tokens.start();
  });
  afterEach(() => {
    tokens.stop();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(consoleLines.join('\n')).not.toMatch(/tok-[a-z0-9-]*secret/);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function fetchToken(accessToken: string, expiresAt: number, options?: { forceRefresh?: boolean }): Promise<IntegrationAccessToken> {
    const pending = tokens.get('linear', 'ws-1', options);
    await settle();
    directory.answerToken({ accessToken, expiresAt, appUserId: 'app-user-1' });
    return pending;
  }

  it('reuses the cached token before expiresAt - 5 min and renews through integration-token after, with no provider call', async () => {
    const expiresAt = NOW + HOUR;
    await expect(fetchToken('tok-first-secret', expiresAt)).resolves.toEqual({ accessToken: 'tok-first-secret', expiresAt, appUserId: 'app-user-1' });
    expect(directory.tokenRequests()).toHaveLength(1);
    expect(directory.tokenRequests()[0]).toMatchObject({ provider: 'linear', workspaceId: 'ws-1', forceRefresh: false });

    now = expiresAt - TOKEN_RENEW_MARGIN_MS - 1;
    await expect(tokens.get('linear', 'ws-1')).resolves.toMatchObject({ accessToken: 'tok-first-secret' });
    expect(directory.tokenRequests()).toHaveLength(1);

    now = expiresAt - TOKEN_RENEW_MARGIN_MS;
    await expect(fetchToken('tok-second-secret', expiresAt + HOUR)).resolves.toMatchObject({ accessToken: 'tok-second-secret' });
    expect(directory.tokenRequests()).toHaveLength(2);
    expect(directory.tokenRequests()[1]).toMatchObject({ forceRefresh: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends one request for concurrent gets of the same key', async () => {
    const first = tokens.get('linear', 'ws-1');
    const second = tokens.get('linear', 'ws-1');
    await settle();
    expect(directory.tokenRequests()).toHaveLength(1);
    directory.answerToken({ accessToken: 'tok-shared-secret', expiresAt: NOW + HOUR, appUserId: 'app-user-1' });
    await expect(first).resolves.toMatchObject({ accessToken: 'tok-shared-secret' });
    await expect(second).resolves.toMatchObject({ accessToken: 'tok-shared-secret' });
  });

  it('withToken retries once with forceRefresh after a 401 and returns the second result', async () => {
    await fetchToken('tok-stale-secret', NOW + HOUR);
    const seen: string[] = [];
    const call = vi.fn(async (token: IntegrationAccessToken) => {
      seen.push(token.accessToken);
      if (token.accessToken === 'tok-stale-secret') throw new ProviderUnauthorizedError();
      return 'members';
    });
    const pending = tokens.withToken('linear', 'ws-1', call);
    await settle();
    expect(directory.tokenRequests()).toHaveLength(2);
    expect(directory.tokenRequests()[1]).toMatchObject({ forceRefresh: true });
    directory.answerToken({ accessToken: 'tok-renewed-secret', expiresAt: NOW + 2 * HOUR, appUserId: 'app-user-1' });
    await expect(pending).resolves.toBe('members');
    expect(seen).toEqual(['tok-stale-secret', 'tok-renewed-secret']);
    await expect(tokens.get('linear', 'ws-1')).resolves.toMatchObject({ accessToken: 'tok-renewed-secret' });
  });

  it('withToken propagates a second 401 after exactly two calls', async () => {
    await fetchToken('tok-a-secret', NOW + HOUR);
    const call = vi.fn(async () => {
      throw new ProviderUnauthorizedError();
    });
    const pending = tokens.withToken('linear', 'ws-1', call).catch((e: unknown) => e);
    await settle();
    directory.answerToken({ accessToken: 'tok-b-secret', expiresAt: NOW + HOUR, appUserId: 'app-user-1' });
    expect(await pending).toBeInstanceOf(ProviderUnauthorizedError);
    expect(call).toHaveBeenCalledTimes(2);
    expect(directory.tokenRequests()).toHaveLength(2);
  });

  it('clears the cache on integration-changed and on welcome', async () => {
    await fetchToken('tok-a-secret', NOW + HOUR);
    directory.emit({ type: 'integration-changed' });
    await expect(fetchToken('tok-b-secret', NOW + HOUR)).resolves.toMatchObject({ accessToken: 'tok-b-secret' });
    expect(directory.tokenRequests()).toHaveLength(2);

    directory.emit({ type: 'welcome' } as unknown as DirectoryToMachineFrame);
    await expect(fetchToken('tok-c-secret', NOW + HOUR)).resolves.toMatchObject({ accessToken: 'tok-c-secret' });
    expect(directory.tokenRequests()).toHaveLength(3);
  });

  it('rejects malformed_answer for an unopenable or malformed sealed answer', async () => {
    const garbled = tokens.get('linear', 'ws-1').catch((e: unknown) => e);
    await settle();
    const last = directory.tokenRequests().at(-1)!;
    directory.emit({ type: 'integration-token-result', requestId: last.requestId, sealed: Buffer.from('not a sealed box at all, long enough to try opening it').toString('base64') });
    const first = await garbled;
    expect(first).toBeInstanceOf(IntegrationRequestError);
    expect((first as IntegrationRequestError).code).toBe('malformed_answer');

    const missingField = tokens.get('linear', 'ws-1').catch((e: unknown) => e);
    await settle();
    directory.answerToken({ accessToken: 'tok-no-expiry-secret', appUserId: 'app-user-1' });
    const second = await missingField;
    expect((second as IntegrationRequestError).code).toBe('malformed_answer');
    expect((second as Error).message).not.toContain('tok-no-expiry-secret');
  });

  it('propagates a directory error and refetches on the next get', async () => {
    const failing = tokens.get('linear', 'ws-1').catch((e: unknown) => e);
    await settle();
    const last = directory.tokenRequests().at(-1)!;
    directory.emit({ type: 'error', code: 'not_target_machine', message: 'Only the target machine may fetch this token', requestId: last.requestId });
    expect(((await failing) as IntegrationRequestError).code).toBe('not_target_machine');
    await expect(fetchToken('tok-after-error-secret', NOW + HOUR)).resolves.toMatchObject({ accessToken: 'tok-after-error-secret' });
  });

  it('never writes a token to the console through a 401 retry', async () => {
    await fetchToken('tok-console-secret', NOW + HOUR);
    const call = vi.fn(async () => {
      throw new ProviderUnauthorizedError();
    });
    const pending = tokens.withToken('linear', 'ws-1', call).catch((e: unknown) => e);
    await settle();
    directory.answerToken({ accessToken: 'tok-console-secret-2', expiresAt: NOW + HOUR, appUserId: 'app-user-1' });
    const error = await pending;
    console.error(error);
    expect(consoleLines.join('\n')).not.toContain('tok-console-secret');
  });
});
