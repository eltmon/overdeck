import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, MachineToDirectoryFrame } from '@overdeck/contracts';
import {
  INTEGRATION_REQUEST_TIMEOUT_MS,
  IntegrationRequestError,
  requestIntegration,
  type IntegrationDirectoryPort,
} from '../integration-requests.js';

type AnyHandler = (frame: DirectoryToMachineFrame) => void;

class FakeDirectory implements IntegrationDirectoryPort {
  online = true;
  sendResult = true;
  readonly sent: MachineToDirectoryFrame[] = [];
  readonly handlers = new Map<string, Set<AnyHandler>>();

  isOnline(): boolean {
    return this.online;
  }

  send(frame: MachineToDirectoryFrame): boolean {
    this.sent.push(frame);
    return this.sendResult;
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

  subscriberCount(): number {
    let count = 0;
    for (const set of this.handlers.values()) count += set.size;
    return count;
  }

  lastRequestId(): string {
    const frame = this.sent.at(-1) as { requestId?: string } | undefined;
    if (!frame?.requestId) throw new Error('no request sent');
    return frame.requestId;
  }
}

describe('requestIntegration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with the integration-installs frame that carries its requestId and ignores another requestId', async () => {
    const directory = new FakeDirectory();
    let settled = false;
    const pending = requestIntegration(directory, { type: 'integration-list' }).finally(() => {
      settled = true;
    });
    expect(directory.sent).toHaveLength(1);
    expect(directory.sent[0]?.type).toBe('integration-list');
    const requestId = directory.lastRequestId();
    expect(requestId).toMatch(/^[0-9a-f]{16}$/);

    directory.emit({ type: 'integration-installs', requestId: 'someone-else', installs: [] });
    await Promise.resolve();
    expect(settled).toBe(false);

    const answer = { type: 'integration-installs', requestId, installs: [] } as const;
    directory.emit(answer);
    await expect(pending).resolves.toEqual(answer);
    expect(directory.subscriberCount()).toBe(0);
  });

  it('answers integration-token with integration-token-result and install-start with integration-install-url', async () => {
    const directory = new FakeDirectory();
    const token = requestIntegration(directory, { type: 'integration-token', provider: 'linear', workspaceId: 'ws-1', forceRefresh: false });
    const tokenId = directory.lastRequestId();
    directory.emit({ type: 'integration-installs', requestId: tokenId, installs: [] });
    directory.emit({ type: 'integration-token-result', requestId: tokenId, sealed: 'c2VhbGVk' });
    await expect(token).resolves.toMatchObject({ type: 'integration-token-result', sealed: 'c2VhbGVk' });

    const start = requestIntegration(directory, { type: 'integration-install-start', provider: 'linear' });
    const startId = directory.lastRequestId();
    directory.emit({ type: 'integration-install-url', requestId: startId, url: 'https://overdeck.ai/x', expiresAt: 1 });
    await expect(start).resolves.toMatchObject({ type: 'integration-install-url', url: 'https://overdeck.ai/x' });
    expect(directory.subscriberCount()).toBe(0);
  });

  it('answers integration-chat with its result', async () => {
    const directory = new FakeDirectory();
    const call = { op: 'post', postId: 'p1', space: 'AAAA', thread: null, viewer: null, message: { kind: 'text', text: 'hi' } } as const;
    const pending = requestIntegration(directory, { type: 'integration-chat', provider: 'google-chat', workspaceId: '42', call });
    const requestId = directory.lastRequestId();
    expect(directory.sent).toEqual([{ type: 'integration-chat', provider: 'google-chat', workspaceId: '42', call, requestId }]);
    directory.emit({ type: 'integration-chat-result', requestId: 'someone-else', ok: false, error: 'refused', retryAfterSeconds: null });
    directory.emit({ type: 'integration-chat-result', requestId, ok: true, answer: { op: 'post', thread: 't1' } });
    await expect(pending).resolves.toMatchObject({ ok: true, answer: { op: 'post', thread: 't1' } });
    expect(directory.subscriberCount()).toBe(0);
  });

  it('rejects with the error frame code when an error with its requestId arrives', async () => {
    const directory = new FakeDirectory();
    const pending = requestIntegration(directory, { type: 'integration-token', provider: 'linear', workspaceId: 'ws-1', forceRefresh: true });
    const requestId = directory.lastRequestId();
    directory.emit({ type: 'error', code: 'unauthorized', message: 'other request', requestId: 'not-mine' });
    directory.emit({ type: 'error', code: 'reconnect_required', message: 'Reconnect the Linear install', requestId });
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntegrationRequestError);
    expect((error as IntegrationRequestError).code).toBe('reconnect_required');
    expect((error as IntegrationRequestError).message).toBe('Reconnect the Linear install');
    expect(directory.subscriberCount()).toBe(0);
  });

  it('rejects with timeout after 10 s without an answer and leaves no subscribers', async () => {
    const directory = new FakeDirectory();
    const pending = requestIntegration(directory, { type: 'integration-list' });
    const caught = pending.catch((e: unknown) => e);
    expect(directory.subscriberCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(INTEGRATION_REQUEST_TIMEOUT_MS - 1);
    expect(directory.subscriberCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    const error = await caught;
    expect(error).toBeInstanceOf(IntegrationRequestError);
    expect((error as IntegrationRequestError).code).toBe('timeout');
    expect(directory.subscriberCount()).toBe(0);
  });

  it('rejects offline and sends no frame when the directory is offline or missing', async () => {
    const directory = new FakeDirectory();
    directory.online = false;
    const error = await requestIntegration(directory, { type: 'integration-list' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntegrationRequestError);
    expect((error as IntegrationRequestError).code).toBe('offline');
    expect((error as IntegrationRequestError).message).toBe('Sign in with pan account login and wait for the overdeck.ai directory to connect');
    expect(directory.sent).toHaveLength(0);
    expect(directory.subscriberCount()).toBe(0);

    const missing = await requestIntegration(null, { type: 'integration-list' }).catch((e: unknown) => e);
    expect((missing as IntegrationRequestError).code).toBe('offline');
  });

  it('rejects offline and unsubscribes when send returns false', async () => {
    const directory = new FakeDirectory();
    directory.sendResult = false;
    const error = await requestIntegration(directory, { type: 'integration-list' }).catch((e: unknown) => e);
    expect((error as IntegrationRequestError).code).toBe('offline');
    expect(directory.subscriberCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(INTEGRATION_REQUEST_TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });
});
