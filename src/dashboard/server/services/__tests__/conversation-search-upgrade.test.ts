import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The watcher only starts with an enabled embedding provider.
vi.mock('../../../../lib/conversation-search/embedding-provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/conversation-search/embedding-provider.js')>()),
  createConversationEmbeddingProvider: vi.fn(() => ({ provider: 'openai', model: 'text-embedding-3-small', enabled: true })),
}));
// A started runner's default jobs never answer; they reject when the runner stops.
vi.mock('../dashboard-db-task.js', () => ({
  runDashboardDbJob: vi.fn((_operation: string, _payload: unknown, _progress: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
    })),
}));

import type { NormalizedConversationSearchConfig } from '../../../../lib/config-yaml.js';
import type { UpgradeIndexStep } from '../../../../lib/conversation-search/chunk-search-jobs.js';
import type { ConversationUpgradeScanResult } from '../../../../lib/conversation-search/indexer.js';
import { startConversationSearchWatcher, stopConversationSearchWatcher } from '../conversation-search-watcher.js';
import {
  getConversationSearchUpgradeProgress,
  startConversationSearchUpgrade,
  stopConversationSearchUpgrade,
  UPGRADE_PAUSE_MS,
  UPGRADE_RETRY_MS,
  type ConversationSearchUpgradeDeps,
} from '../conversation-search-upgrade.js';

const config: NormalizedConversationSearchConfig = {
  enabled: true,
  provider: 'openai',
  model: 'text-embedding-3-small',
  apiKeyRef: undefined,
  dbPath: '/home/test/.overdeck/conversation-search/embeddings.db',
};

type Step = UpgradeIndexStep['step'];

/** A runJob fake that records each call and answers by step. */
function fakeJobs(answers: Partial<Record<Step, (payload: UpgradeIndexStep) => unknown>> = {}) {
  const calls: Array<{ step: Step; payload: UpgradeIndexStep }> = [];
  const runJob = vi.fn(async (payload: UpgradeIndexStep & { dbPath: string; model: string }) => {
    calls.push({ step: payload.step, payload });
    const answer = answers[payload.step];
    if (answer) return answer(payload);
    return { available: true, value: { done: true, processed: 0, files: payload.step === 'list-files' ? [] : undefined } };
  });
  return { calls, runJob: runJob as unknown as ConversationSearchUpgradeDeps['runJob'] };
}

function deps(overrides: Partial<ConversationSearchUpgradeDeps>): Partial<ConversationSearchUpgradeDeps> {
  return {
    stat: async (filePath: string) => ({ mtimeMs: filePath.endsWith('new.jsonl') ? 2_000 : 1_000 }),
    log: { log: vi.fn(), warn: vi.fn() },
    providerEnabled: () => true,
    scanFile: vi.fn(async () => ({ blobRanges: [], queuedChunksIndexed: 0 })),
    ...overrides,
  };
}

describe('conversation-search index upgrade runner (PAN-5850)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await stopConversationSearchUpgrade();
    vi.useRealTimers();
  });

  it('runs the origin phase, then the bit phase, then the files newest first', async () => {
    const jobs = fakeJobs({
      'list-files': () => ({ available: true, value: { done: true, processed: 0, files: ['/p/old.jsonl', '/p/new.jsonl'] } }),
    });
    const scanned: string[] = [];
    const scanFile = vi.fn(async ({ filePath }: { filePath: string }) => {
      scanned.push(filePath);
      return { blobRanges: [], queuedChunksIndexed: 0 };
    });

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob, scanFile }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 10);

    expect(jobs.calls.map((call) => call.step)).toEqual(['origin', 'bit', 'list-files', 'purge-file', 'purge-file']);
    expect(scanned).toEqual(['/p/new.jsonl', '/p/old.jsonl']);
    expect(jobs.calls.filter((call) => call.step === 'purge-file').map((call) => (call.payload as { filePath: string }).filePath))
      .toEqual(['/p/new.jsonl', '/p/old.jsonl']);
  });

  it('repeats a phase step until it reports done', async () => {
    let originCalls = 0;
    const jobs = fakeJobs({
      origin: () => ({ available: true, value: { done: ++originCalls === 3, processed: 2000 } }),
    });

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 10);

    expect(jobs.calls.map((call) => call.step)).toEqual(['origin', 'origin', 'origin', 'bit', 'list-files']);
  });

  it('purges each file only after its scan resolves, with the ranges that scan returned', async () => {
    const jobs = fakeJobs({
      'list-files': () => ({ available: true, value: { done: true, processed: 0, files: ['/p/old.jsonl', '/p/new.jsonl'] } }),
    });
    const finishScan = new Map<string, (result: ConversationUpgradeScanResult) => void>();
    const scanFile = vi.fn(({ filePath }: { filePath: string }) =>
      new Promise<ConversationUpgradeScanResult>((resolve) => { finishScan.set(filePath, resolve); }));
    const purges = () => jobs.calls.filter((call) => call.step === 'purge-file').map((call) => call.payload);

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob, scanFile }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 10);
    expect(scanFile).toHaveBeenCalledTimes(1);
    expect(purges()).toEqual([]);

    finishScan.get('/p/new.jsonl')!({ blobRanges: [[10, 20], [40, 90]], queuedChunksIndexed: 1 });
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 2);
    expect(purges()).toEqual([
      { dbPath: config.dbPath, model: config.model, step: 'purge-file', filePath: '/p/new.jsonl', sessionId: 'new', ranges: [[10, 20], [40, 90]] },
    ]);
    expect(scanFile).toHaveBeenCalledTimes(2);

    finishScan.get('/p/old.jsonl')!({ blobRanges: [[0, 5]], queuedChunksIndexed: 0 });
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 2);
    expect(purges()).toHaveLength(2);
    expect(purges()[1]).toMatchObject({ filePath: '/p/old.jsonl', sessionId: 'old', ranges: [[0, 5]] });
  });

  it('skips a file whose scan fails, leaving it unpurged for the next run', async () => {
    const jobs = fakeJobs({
      'list-files': () => ({ available: true, value: { done: true, processed: 0, files: ['/p/new.jsonl', '/p/old.jsonl'] } }),
    });
    const scanFile = vi.fn(async ({ filePath }: { filePath: string }) => {
      if (filePath === '/p/new.jsonl') throw new Error('read failed');
      return { blobRanges: [], queuedChunksIndexed: 0 };
    });

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob, scanFile }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 10);

    expect(jobs.calls.filter((call) => call.step === 'purge-file').map((call) => (call.payload as { filePath: string }).filePath))
      .toEqual(['/p/old.jsonl']);
  });

  it('retries a failing step after 60 s', async () => {
    let failures = 1;
    const jobs = fakeJobs({
      origin: () => {
        if (failures-- > 0) throw new Error('database is locked');
        return { available: true, value: { done: true, processed: 0 } };
      },
    });
    const log = { log: vi.fn(), warn: vi.fn() };

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob, log }));
    await vi.advanceTimersByTimeAsync(UPGRADE_RETRY_MS - 1);

    expect(jobs.calls.map((call) => call.step)).toEqual(['origin']);
    expect(log.warn).toHaveBeenCalledWith('[conversation-search] index upgrade step failed; retrying in 60 s:', expect.any(Error));

    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.calls.map((call) => call.step)).toEqual(['origin', 'origin']);
  });

  it('skips the file phase when the embedding provider is disabled', async () => {
    const jobs = fakeJobs();
    const scanFile = vi.fn();

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob, scanFile, providerEnabled: () => false }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 10);

    expect(jobs.calls.map((call) => call.step)).toEqual(['origin', 'bit']);
    expect(scanFile).not.toHaveBeenCalled();
  });

  it('stop ends the loop with no further job calls', async () => {
    const jobs = fakeJobs({ origin: () => ({ available: true, value: { done: false, processed: 2000 } }) });

    startConversationSearchUpgrade(config, deps({ runJob: jobs.runJob }));
    await vi.advanceTimersByTimeAsync(UPGRADE_PAUSE_MS * 3);
    const before = jobs.calls.length;
    expect(before).toBeGreaterThan(1);

    await stopConversationSearchUpgrade();
    await vi.advanceTimersByTimeAsync(UPGRADE_RETRY_MS * 2);

    expect(jobs.calls.length).toBe(before);
  });
});

describe('watcher start and the upgrade runner (PAN-5850)', () => {
  const watcherDeps = {
    config,
    roots: ['/nonexistent-root'],
    watchFactory: () => {
      const watcher = { on: () => watcher, close: () => undefined };
      return watcher;
    },
    indexAll: async () => ({
      filesScanned: 0, filesIndexed: 0, chunksIndexed: 0, chunksSkipped: 0, sessionsPruned: 0, errors: [], disabled: false,
    }),
    log: { log: vi.fn(), warn: vi.fn() },
  };

  afterEach(async () => {
    await stopConversationSearchWatcher();
  });

  it('does not start the runner when startUpgrade is not set', () => {
    expect(startConversationSearchWatcher(watcherDeps)).not.toBeNull();
    expect(getConversationSearchUpgradeProgress()).toBeNull();
  });

  it('starts the runner with startUpgrade: true, and stopping the watcher stops it', async () => {
    expect(startConversationSearchWatcher({ ...watcherDeps, startUpgrade: true })).not.toBeNull();
    expect(getConversationSearchUpgradeProgress()).not.toBeNull();

    await stopConversationSearchWatcher();
    expect(getConversationSearchUpgradeProgress()).toBeNull();
  });
});
