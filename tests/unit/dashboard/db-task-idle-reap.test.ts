import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface PostedMessage {
  id?: string;
  operation?: string;
  payload?: unknown;
  control?: 'shutdown';
}

class FakeWorker extends EventEmitter {
  readonly posted: PostedMessage[] = [];
  readonly postMessage = vi.fn((message: PostedMessage) => {
    this.posted.push(message);
  });
  readonly terminate = vi.fn(async () => 0);

  jobs(): PostedMessage[] {
    return this.posted.filter((message) => message.control === undefined);
  }

  shutdowns(): number {
    return this.posted.filter((message) => message.control === 'shutdown').length;
  }

  answer(id: string, result: unknown): void {
    this.emit('message', { id, ok: true, result });
  }
}

const spawned = vi.hoisted(() => ({ workers: [] as unknown[] }));

vi.mock('../../../src/lib/module-worker.js', () => ({
  spawnModuleWorker: vi.fn(() => {
    const worker = new FakeWorker();
    spawned.workers.push(worker);
    return worker;
  }),
}));

import { IDLE_WORKER_TTL_MS, __testInternals, runDashboardDbJob } from '../../../src/dashboard/server/services/dashboard-db-task.js';

function worker(index: number): FakeWorker {
  return spawned.workers[index] as FakeWorker;
}

describe('dashboard DB jobs: idle worker reap (PAN-6437)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawned.workers.length = 0;
    __testInternals.forceWorkerPath(true);
  });

  afterEach(async () => {
    __testInternals.forceWorkerPath(false);
    await __testInternals.terminateWorkers();
    vi.useRealTimers();
  });

  it('posts { control: shutdown } after IDLE_WORKER_TTL_MS with nothing outstanding, and the next job spawns a new worker', async () => {
    const job = runDashboardDbJob('getConversationByName', 'conv-a');
    const first = worker(0);
    first.answer(first.jobs()[0]!.id!, { name: 'conv-a' });
    await expect(job).resolves.toEqual({ name: 'conv-a' });

    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS - 1);
    expect(first.shutdowns()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.posted.at(-1)).toEqual({ control: 'shutdown' });

    const next = runDashboardDbJob('getConversationByName', 'conv-b');
    expect(spawned.workers).toHaveLength(2);
    expect(worker(1).jobs()).toHaveLength(1);
    expect(first.jobs()).toHaveLength(1);
    worker(1).answer(worker(1).jobs()[0]!.id!, { name: 'conv-b' });
    await expect(next).resolves.toEqual({ name: 'conv-b' });
  });

  it('does not reap while an aborted job is still unanswered by the worker', async () => {
    const controller = new AbortController();
    const job = runDashboardDbJob('getConversationByName', 'conv-a', undefined, { signal: controller.signal });
    const first = worker(0);
    controller.abort(new Error('caller left'));
    await expect(job).rejects.toThrow('caller left');

    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS * 2);
    expect(first.shutdowns()).toBe(0);

    first.answer(first.jobs()[0]!.id!, 'discarded');
    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS - 1);
    expect(first.shutdowns()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.shutdowns()).toBe(1);
  });

  it('a new job before the TTL cancels the pending reap', async () => {
    const firstJob = runDashboardDbJob('getConversationByName', 'conv-a');
    const first = worker(0);
    first.answer(first.jobs()[0]!.id!, 'a');
    await firstJob;

    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS - 1_000);
    const secondJob = runDashboardDbJob('getConversationByName', 'conv-b');
    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS * 2);

    expect(first.shutdowns()).toBe(0);
    expect(spawned.workers).toHaveLength(1);
    first.answer(first.jobs()[1]!.id!, 'b');
    await expect(secondJob).resolves.toBe('b');
  });

  it('terminates a retired worker that does not exit within 2 s', async () => {
    const job = runDashboardDbJob('getConversationByName', 'conv-a');
    const first = worker(0);
    first.answer(first.jobs()[0]!.id!, 'a');
    await job;

    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS);
    expect(first.shutdowns()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(first.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not terminate a retired worker that exits within the grace period', async () => {
    const job = runDashboardDbJob('getConversationByName', 'conv-a');
    const first = worker(0);
    first.answer(first.jobs()[0]!.id!, 'a');
    await job;

    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS);
    first.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.terminate).not.toHaveBeenCalled();
  });

  it("an exit or error from a retired worker never rejects the replacement worker's pending job", async () => {
    const job = runDashboardDbJob('getConversationByName', 'conv-a');
    const retired = worker(0);
    retired.answer(retired.jobs()[0]!.id!, 'a');
    await job;
    await vi.advanceTimersByTimeAsync(IDLE_WORKER_TTL_MS);
    expect(retired.shutdowns()).toBe(1);

    const replacementJob = runDashboardDbJob('getConversationByName', 'conv-b');
    const replacement = worker(1);
    let settled = false;
    void replacementJob.then(() => { settled = true; }, () => { settled = true; });

    retired.emit('exit', 1);
    retired.emit('error', new Error('retired worker crashed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    replacement.answer(replacement.jobs()[0]!.id!, 'b');
    await expect(replacementJob).resolves.toBe('b');
  });
});
