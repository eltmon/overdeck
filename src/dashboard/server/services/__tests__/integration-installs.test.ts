import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, IntegrationInstallView, MachineToDirectoryFrame } from '@overdeck/contracts';
import { IntegrationInstalls } from '../integration-installs.js';
import { INTEGRATION_REQUEST_TIMEOUT_MS, IntegrationRequestError, type IntegrationDirectoryPort } from '../integration-requests.js';

type AnyHandler = (frame: DirectoryToMachineFrame) => void;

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

  lists(): Array<{ requestId: string }> {
    return this.sent.filter((frame): frame is Extract<MachineToDirectoryFrame, { type: 'integration-list' }> => frame.type === 'integration-list');
  }

  answerLast(installs: readonly IntegrationInstallView[]): void {
    const last = this.lists().at(-1);
    if (!last) throw new Error('no integration-list sent');
    this.emit({ type: 'integration-installs', requestId: last.requestId, installs });
  }
}

function view(workspaceId: string, allowlist: IntegrationInstallView['allowlist'] = []): IntegrationInstallView {
  return {
    provider: 'linear',
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    environmentId: 'env-1',
    status: 'active',
    installedAt: 1,
    installer: { id: 'u-installer', name: 'Installer' },
    allowlist,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('IntegrationInstalls', () => {
  let directory: FakeDirectory;
  let installs: IntegrationInstalls;

  beforeEach(() => {
    vi.useFakeTimers();
    directory = new FakeDirectory();
    installs = new IntegrationInstalls(directory);
    installs.start();
  });
  afterEach(() => {
    installs.stop();
    vi.useRealTimers();
  });

  it('sends one integration-list for two concurrent list() calls and none for a cached list', async () => {
    const first = installs.list();
    const second = installs.list();
    expect(directory.lists()).toHaveLength(1);
    directory.answerLast([view('ws-1')]);
    await expect(first).resolves.toEqual([view('ws-1')]);
    await expect(second).resolves.toEqual([view('ws-1')]);

    await expect(installs.list()).resolves.toEqual([view('ws-1')]);
    await expect(installs.get('linear', 'ws-1')).resolves.toEqual(view('ws-1'));
    await expect(installs.get('linear', 'ws-missing')).resolves.toBeNull();
    expect(directory.lists()).toHaveLength(1);
  });

  it('sends a new integration-list for get with fresh: true on a filled cache', async () => {
    const filled = installs.list();
    directory.answerLast([view('ws-1')]);
    await filled;

    const fresh = installs.get('linear', 'ws-1', { fresh: true });
    await flush();
    expect(directory.lists()).toHaveLength(2);
    directory.answerLast([view('ws-1', [{ id: 'u-new', name: 'New' }])]);
    await expect(fresh).resolves.toMatchObject({ allowlist: [{ id: 'u-new' }] });
  });

  it('sends a new request after integration-changed or welcome', async () => {
    const filled = installs.list();
    directory.answerLast([view('ws-1')]);
    await filled;

    directory.emit({ type: 'integration-changed' });
    const afterChange = installs.list();
    expect(directory.lists()).toHaveLength(2);
    directory.answerLast([]);
    await expect(afterChange).resolves.toEqual([]);

    directory.emit({
      type: 'welcome',
      protocol: 1,
      plan: 'free',
      maxMachines: 3,
      relayAllowed: false,
      inboxAllowed: false,
      relay: { month: '2026-12', bytesUsed: 0 },
      machines: [],
    } as unknown as DirectoryToMachineFrame);
    const afterWelcome = installs.list();
    expect(directory.lists()).toHaveLength(3);
    directory.answerLast([view('ws-2')]);
    await expect(afterWelcome).resolves.toEqual([view('ws-2')]);
  });

  it('updates get() from an integration-installs answer to an allowlist request without a new request', async () => {
    const filled = installs.list();
    directory.answerLast([view('ws-1')]);
    await filled;

    directory.emit({ type: 'integration-installs', requestId: 'allowlist-from-a-route', installs: [view('ws-1', [{ id: 'u-added', name: 'Added' }])] });
    await expect(installs.get('linear', 'ws-1')).resolves.toMatchObject({ allowlist: [{ id: 'u-added' }] });
    expect(directory.lists()).toHaveLength(1);
  });

  it('rejects on timeout and retries on the next call', async () => {
    const first = installs.list().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(INTEGRATION_REQUEST_TIMEOUT_MS);
    const error = await first;
    expect(error).toBeInstanceOf(IntegrationRequestError);
    expect((error as IntegrationRequestError).code).toBe('timeout');

    const retry = installs.list();
    expect(directory.lists()).toHaveLength(2);
    directory.answerLast([view('ws-1')]);
    await expect(retry).resolves.toEqual([view('ws-1')]);
  });

  it('asks a follower\'s list after integration-changed, and gives it every list that arrives', async () => {
    const read = vi.fn();
    installs.follow(read);

    directory.emit({ type: 'integration-changed' });
    expect(directory.lists()).toHaveLength(1);
    directory.answerLast([view('ws-1')]);
    await flush();
    expect(read.mock.calls).toEqual([[[view('ws-1')]]]);

    directory.emit({ type: 'welcome' } as unknown as DirectoryToMachineFrame);
    expect(directory.lists()).toHaveLength(2);
    directory.answerLast([]);
    await flush();
    expect(read.mock.calls.at(-1)).toEqual([[]]);

    installs.stop();
    directory.emit({ type: 'integration-changed' });
    expect(directory.lists()).toHaveLength(2);
  });

  it('gives a follower nothing when the list cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const read = vi.fn();
    installs.follow(read);

    directory.emit({ type: 'integration-changed' });
    await vi.advanceTimersByTimeAsync(INTEGRATION_REQUEST_TIMEOUT_MS);

    expect(read).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
