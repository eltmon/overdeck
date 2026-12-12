import { describe, expect, it, vi } from 'vitest';

// Drive the worker module's own message loop through a fake parentPort, so the
// test sees which function answers a getConversationSearchStats job (PAN-6437).
const { port, statsJob, openPerCall } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const emitter = new EventEmitter() as InstanceType<typeof EventEmitter> & { postMessage: ReturnType<typeof vi.fn> };
  emitter.postMessage = vi.fn();
  return {
    port: emitter,
    statsJob: vi.fn(() => ({ available: true, unavailableReason: undefined, chunkCount: 7, indexedFileCount: 2, lastIndexedAt: null })),
    openPerCall: vi.fn(),
  };
});

vi.mock('node:worker_threads', () => ({ parentPort: port }));
vi.mock('../../../../lib/conversation-search/chunk-search-jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/conversation-search/chunk-search-jobs.js')>()),
  getConversationSearchStatsJob: statsJob,
}));
vi.mock('../../../../lib/overdeck/conversations-search.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversations-search.js')>()),
  getConversationSearchStats: openPerCall,
}));

await import('../dashboard-db-worker.js');

function reply(id: string): Promise<{ id: string; ok: boolean; result?: unknown }> {
  return new Promise((resolve) => {
    const check = () => {
      const call = port.postMessage.mock.calls.find(([message]) => (message as { id: string }).id === id);
      if (call) resolve(call[0] as { id: string; ok: boolean; result?: unknown });
      else setImmediate(check);
    };
    check();
  });
}

describe('dashboard DB worker: conversation-search stats (PAN-6437)', () => {
  it('answers getConversationSearchStats from the cached-handle stats job, never the open-per-call reader', async () => {
    const payload = { dbPath: '/fixture/embeddings.db', model: 'text-embedding-3-small' };

    port.emit('message', { id: 'stats-1', operation: 'getConversationSearchStats', payload });

    await expect(reply('stats-1')).resolves.toMatchObject({
      ok: true,
      result: { available: true, chunkCount: 7, indexedFileCount: 2 },
    });
    expect(statsJob).toHaveBeenCalledWith(payload);
    expect(openPerCall).not.toHaveBeenCalled();
  });
});
