import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6437: the DB worker's idle-reap shutdown. The worker module runs its own
// message loop on a fake parentPort; the close functions and process.exit are spies.
const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const port = new EventEmitter() as InstanceType<typeof EventEmitter> & { postMessage: ReturnType<typeof vi.fn> };
  port.postMessage = vi.fn();
  return {
    port,
    closeChunkSearchHandles: vi.fn(),
    closeOverdeckDatabase: vi.fn(),
    statsJob: vi.fn(),
  };
});

vi.mock('node:worker_threads', () => ({ parentPort: mocks.port }));
vi.mock('../../../src/lib/conversation-search/chunk-search-jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/conversation-search/chunk-search-jobs.js')>()),
  closeChunkSearchHandles: mocks.closeChunkSearchHandles,
  getConversationSearchStatsJob: mocks.statsJob,
}));
vi.mock('../../../src/lib/overdeck/infra.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/infra.js')>()),
  closeOverdeckDatabase: mocks.closeOverdeckDatabase,
}));

await import('../../../src/dashboard/server/services/dashboard-db-worker.js');

function reply(id: string): Promise<{ id: string; ok: boolean; result?: unknown }> {
  return vi.waitFor(() => {
    const call = mocks.port.postMessage.mock.calls.find(([message]) => (message as { id: string }).id === id);
    if (!call) throw new Error(`no reply for ${id} yet`);
    return call[0] as { id: string; ok: boolean; result?: unknown };
  });
}

describe('dashboard DB worker shutdown (PAN-6437)', () => {
  let exit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.closeChunkSearchHandles.mockReset();
    mocks.closeOverdeckDatabase.mockReset();
    mocks.statsJob.mockReset();
    mocks.port.postMessage.mockClear();
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    exit.mockRestore();
  });

  it('on shutdown while idle, closes both handles and exits with code 0', () => {
    mocks.port.emit('message', { control: 'shutdown' });

    expect(mocks.closeChunkSearchHandles).toHaveBeenCalledTimes(1);
    expect(mocks.closeOverdeckDatabase).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(mocks.closeOverdeckDatabase.mock.invocationCallOrder[0]!).toBeLessThan(exit.mock.invocationCallOrder[0]!);
  });

  it('ignores shutdown while a job is running, and the job still answers', async () => {
    let finish!: (value: unknown) => void;
    mocks.statsJob.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    mocks.port.emit('message', { id: 'busy-1', operation: 'getConversationSearchStats', payload: { dbPath: '/x.db', model: 'm' } });
    await vi.waitFor(() => expect(mocks.statsJob).toHaveBeenCalledTimes(1));

    mocks.port.emit('message', { control: 'shutdown' });

    expect(exit).not.toHaveBeenCalled();
    expect(mocks.closeChunkSearchHandles).not.toHaveBeenCalled();
    expect(mocks.closeOverdeckDatabase).not.toHaveBeenCalled();

    finish({ available: true, chunkCount: 3 });
    await expect(reply('busy-1')).resolves.toMatchObject({ ok: true, result: { available: true, chunkCount: 3 } });
    // Let the job's bookkeeping settle so the worker is idle again.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('still closes the overdeck database and exits when closing the embeddings handle throws', () => {
    mocks.closeChunkSearchHandles.mockImplementation(() => { throw new Error('close failed'); });

    mocks.port.emit('message', { control: 'shutdown' });

    expect(mocks.closeOverdeckDatabase).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
