import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6437: the watcher's default index, prune and remove are DB worker jobs on
// the conversation-index lane. These tests mock the job surface and count any
// main-thread embeddings.db open.
const mocks = vi.hoisted(() => ({
  runDashboardDbJob: vi.fn(),
  openEmbeddingsDb: vi.fn(),
  waitForDashboardDbLaneIdle: vi.fn(async (_lane: string) => undefined),
}));
vi.mock('../dashboard-db-task.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-db-task.js')>()),
  runDashboardDbJob: mocks.runDashboardDbJob,
  waitForDashboardDbLaneIdle: mocks.waitForDashboardDbLaneIdle,
}));
vi.mock('../../../../lib/overdeck/conversations-search.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversations-search.js')>()),
  openEmbeddingsDb: mocks.openEmbeddingsDb,
}));

import type { NormalizedConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { ConversationSearchWatcher, stopConversationSearchWatcher } from '../conversation-search-watcher.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { missingHarnesses } from '../../../../lib/conversation-search/harness-coverage.js';
import { FIXTURE_CWD, TRANSCRIPT_FIXTURES, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';

class FakeWatcher {
  handlers = new Map<string, Array<(arg: string) => void>>();
  close = vi.fn(async () => undefined);

  on(event: 'add' | 'change' | 'unlink' | 'error', callback: (arg: string) => void): this {
    const existing = this.handlers.get(event) ?? [];
    existing.push(callback);
    this.handlers.set(event, existing);
    return this;
  }

  emit(event: 'add' | 'change' | 'unlink', filePath: string): void {
    for (const handler of this.handlers.get(event) ?? []) handler(filePath);
  }
}

const EMPTY_INDEX_RESULT = { filesScanned: 1, filesIndexed: 0, chunksIndexed: 0, chunksSkipped: 0, sessionsPruned: 0, errors: [], disabled: false };

function config(dbPath = '/fixture/embeddings.db'): NormalizedConversationSearchConfig {
  return { enabled: true, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath };
}

/** Answer each job like the worker would; `remove` lets a test hold remove jobs open. */
function answerJobs(remove: (filePath: string) => Promise<void> = async () => undefined): void {
  mocks.runDashboardDbJob.mockImplementation(async (operation: string, payload: { filePath?: string }) => {
    if (operation === 'pruneConversationSearchSessions') return { available: true, value: { pruned: 0, withoutCursor: [] } };
    if (operation === 'indexConversationFile') return EMPTY_INDEX_RESULT;
    if (operation === 'removeConversationSearchFile') return remove(payload.filePath!);
    throw new Error(`unexpected job ${operation}`);
  });
}

function jobs(operation: string): unknown[][] {
  return mocks.runDashboardDbJob.mock.calls.filter(([op]) => op === operation);
}

let tmpRoot: string | undefined;
let watcher: ConversationSearchWatcher | undefined;

function emptyRoot(): string {
  tmpRoot = mkdtempSync(join(tmpdir(), 'pan-watcher-worker-'));
  return tmpRoot;
}

function defaultWatcher(roots: string[]): { watcher: ConversationSearchWatcher; fakeWatcher: FakeWatcher } {
  const fakeWatcher = new FakeWatcher();
  watcher = new ConversationSearchWatcher({
    config: config(),
    roots,
    debounceMs: 25,
    watchFactory: vi.fn(() => fakeWatcher),
    log: { log: vi.fn(), warn: vi.fn() },
  });
  return { watcher, fakeWatcher };
}

describe('conversation search watcher: worker dispatch (PAN-6437)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.runDashboardDbJob.mockReset();
    mocks.openEmbeddingsDb.mockReset();
    mocks.waitForDashboardDbLaneIdle.mockReset();
    mocks.waitForDashboardDbLaneIdle.mockImplementation(async () => undefined);
    answerJobs();
  });

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    vi.useRealTimers();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = undefined;
  });

  it('dispatches a changed transcript as an indexConversationFile job on the worker', async () => {
    const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
    active.start();
    await vi.waitFor(() => expect(jobs('pruneConversationSearchSessions')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(0);

    fakeWatcher.emit('change', '/tmp/conversations/session-a.jsonl');
    await vi.advanceTimersByTimeAsync(25);

    expect(jobs('indexConversationFile')).toEqual([
      ['indexConversationFile', { filePath: '/tmp/conversations/session-a.jsonl', config: config(), providerGeneration: expect.any(Number) }, undefined, { signal: expect.any(AbortSignal) }],
    ]);
  });

  it('dispatches an unlinked transcript as a removeConversationSearchFile job', async () => {
    const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
    active.start();
    fakeWatcher.emit('unlink', '/tmp/conversations/session-gone.jsonl');
    await vi.waitFor(() => expect(jobs('removeConversationSearchFile')).toHaveLength(1));

    expect(jobs('removeConversationSearchFile')[0]).toEqual([
      'removeConversationSearchFile',
      { filePath: '/tmp/conversations/session-gone.jsonl', config: config() },
    ]);
  });

  it('the startup sweep posts one pruneConversationSearchSessions job then one indexConversationFile job per discovered file', async () => {
    const root = emptyRoot();
    const projectDir = join(root, '-home-user-project');
    mkdirSync(projectDir);
    const files = ['aaaa.jsonl', 'bbbb.jsonl'].map((name) => join(projectDir, name));
    for (const filePath of files) writeFileSync(filePath, '{}\n');
    const { watcher: active } = defaultWatcher([root]);

    active.start();
    await vi.waitFor(() => expect(jobs('indexConversationFile')).toHaveLength(2));

    expect(mocks.runDashboardDbJob.mock.calls.map(([operation, payload]) => [operation, (payload as { filePath?: string }).filePath])).toEqual([
      ['pruneConversationSearchSessions', undefined],
      ['indexConversationFile', files[0]],
      ['indexConversationFile', files[1]],
    ]);
    expect(jobs('pruneConversationSearchSessions')[0]![1]).toEqual({ dbPath: config().dbPath, model: config().model, files });
  });

  it('never calls openEmbeddingsDb on the main thread across start, events and stop', async () => {
    const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
    active.start();
    await vi.waitFor(() => expect(jobs('pruneConversationSearchSessions')).toHaveLength(1));
    fakeWatcher.emit('change', '/tmp/conversations/session-a.jsonl');
    fakeWatcher.emit('unlink', '/tmp/conversations/session-b.jsonl');
    await vi.advanceTimersByTimeAsync(25);
    await vi.waitFor(() => expect(jobs('indexConversationFile')).toHaveLength(1));
    await active.stop();
    watcher = undefined;

    expect(jobs('removeConversationSearchFile')).toHaveLength(1);
    expect(mocks.openEmbeddingsDb).not.toHaveBeenCalled();
  });

  it('runs at most one remove job at a time during an unlink burst', async () => {
    const releases: Array<() => void> = [];
    answerJobs(() => new Promise<void>((resolve) => releases.push(resolve)));
    const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
    active.start();

    for (let i = 0; i < 40; i += 1) fakeWatcher.emit('unlink', `/tmp/conversations/session-${i}.jsonl`);
    await vi.waitFor(() => expect(jobs('removeConversationSearchFile')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(jobs('removeConversationSearchFile')).toHaveLength(1);

    releases[0]!();
    await vi.waitFor(() => expect(jobs('removeConversationSearchFile')).toHaveLength(2));
    expect(jobs('removeConversationSearchFile')[1]![1]).toEqual({ filePath: '/tmp/conversations/session-1.jsonl', config: config() });

    // Let the rest drain so stop() does not wait on held jobs.
    answerJobs();
    for (const release of releases.slice(1)) release();
    await vi.waitFor(() => expect(jobs('removeConversationSearchFile')).toHaveLength(40));
  });
  it('stopConversationSearchWatcher({ drainIndexLane: true }) waits for the conversation-index lane; a plain stop does not (PAN-6461)', async () => {
    let release!: () => void;
    mocks.waitForDashboardDbLaneIdle.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined); }));

    let stopped = false;
    const drained = stopConversationSearchWatcher({ drainIndexLane: true }).then(() => { stopped = true; });
    await vi.waitFor(() => expect(mocks.waitForDashboardDbLaneIdle).toHaveBeenCalledWith('conversation-index'));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    release();
    await drained;
    expect(stopped).toBe(true);

    mocks.waitForDashboardDbLaneIdle.mockClear();
    await stopConversationSearchWatcher();
    expect(mocks.waitForDashboardDbLaneIdle).not.toHaveBeenCalled();
  });
  it('a second watcher sends a larger providerGeneration than the first (PAN-6461)', async () => {
    const generationOf = async (): Promise<number> => {
      mocks.runDashboardDbJob.mockClear();
      const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
      active.start();
      await vi.waitFor(() => expect(jobs('pruneConversationSearchSessions')).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(0);
      fakeWatcher.emit('change', '/tmp/conversations/session-gen.jsonl');
      await vi.advanceTimersByTimeAsync(25);
      const [, payload] = jobs('indexConversationFile')[0] as [string, { providerGeneration: number }];
      await active.stop();
      watcher = undefined;
      rmSync(tmpRoot!, { recursive: true, force: true });
      tmpRoot = undefined;
      return payload.providerGeneration;
    };

    const first = await generationOf();
    const second = await generationOf();
    expect(typeof first).toBe('number');
    expect(second).toBeGreaterThan(first);
  });
  it('a recreated file is indexed only after its pending unlink removal, while other files still index (PAN-6461)', async () => {
    const holds = new Map<string, () => void>();
    answerJobs((filePath) => new Promise<void>((resolve) => holds.set(filePath, resolve)));
    const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
    active.start();
    await vi.waitFor(() => expect(jobs('pruneConversationSearchSessions')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(0);

    const fileA = '/tmp/conversations/session-a.jsonl';
    const fileB = '/tmp/conversations/session-b.jsonl';
    const fileC = '/tmp/conversations/session-c.jsonl';
    fakeWatcher.emit('unlink', fileB);
    fakeWatcher.emit('unlink', fileA);
    fakeWatcher.emit('add', fileA);
    fakeWatcher.emit('change', fileC);
    await vi.advanceTimersByTimeAsync(25);

    const indexedPaths = () => jobs('indexConversationFile').map(([, payload]) => (payload as { filePath: string }).filePath);
    expect(indexedPaths()).toEqual([fileC]);

    holds.get(fileB)!();
    await vi.waitFor(() => expect(holds.has(fileA)).toBe(true));
    await vi.advanceTimersByTimeAsync(0);
    expect(indexedPaths()).toEqual([fileC]);

    holds.get(fileA)!();
    await vi.waitFor(() => expect(indexedPaths()).toEqual([fileC, fileA]));

    const order = mocks.runDashboardDbJob.mock.calls
      .map(([op, payload]) => `${op as string}:${(payload as { filePath?: string }).filePath ?? ''}`);
    expect(order.indexOf(`removeConversationSearchFile:${fileA}`))
      .toBeLessThan(order.indexOf(`indexConversationFile:${fileA}`));
  });

  it('indexes nothing in low-data mode, then sweeps and drains once it is off (PAN-7396)', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    try {
      const { watcher: active, fakeWatcher } = defaultWatcher([emptyRoot()]);
      active.start();
      fakeWatcher.emit('change', '/tmp/conversations/session-a.jsonl');
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(mocks.runDashboardDbJob).not.toHaveBeenCalled();
      setDataModeState({ setting: 'auto', low: false, reason: null });
      await eventually(() => expect(jobs('indexConversationFile')).toHaveLength(1));
      expect(jobs('pruneConversationSearchSessions')).toHaveLength(1);
    } finally {
      resetDataModeForTests();
    }
  });

  it('tells the search which harness is not fully indexed, until its files are (PAN-2649)', async () => {
    const home = emptyRoot();
    vi.stubEnv('HOME', home);
    vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
    try {
      const user = (kind: 'codex-rollout-jsonl' | 'muse-jsonl' | 'acp-jsonl', name: string) => writeTranscript(kind, home, name, TRANSCRIPT_FIXTURES[kind].user('words'));
      const codex = user('codex-rollout-jsonl', 'conv-codex');
      const muse = user('muse-jsonl', 'conv-muse');
      const release = new Map<string, () => void>();
      let failing = true;
      mocks.runDashboardDbJob.mockImplementation(async (operation: string, payload: { filePath: string }) => {
        if (operation === 'pruneConversationSearchSessions') return { available: true, value: { pruned: 0, withoutCursor: [codex] } };
        if (operation !== 'indexConversationFile') return undefined;
        if (payload.filePath === codex) await new Promise<void>((resolve) => release.set(codex, resolve));
        const failed = payload.filePath !== codex && failing;
        return { ...EMPTY_INDEX_RESULT, errors: failed ? [{ filePath: payload.filePath, message: 'quota' }] : [] };
      });
      const fakeWatcher = new FakeWatcher();
      watcher = new ConversationSearchWatcher({ config: config(), debounceMs: 25, watchFactory: () => fakeWatcher, log: { log: vi.fn(), warn: vi.fn() } });
      watcher.start();

      await eventually(() => expect(release.has(codex)).toBe(true));
      expect(missingHarnesses()?.text).toContain('Codex (1 of 1 conversations still being indexed)');
      release.get(codex)!();
      await eventually(() => expect(missingHarnesses()?.text).toBe('Not fully searched: Muse Code (1 conversation could not be indexed).'));

      // A file the sweep never saw: the agent's own state names the harness.
      const grok = user('acp-jsonl', 'agent-grok');
      writeFileSync(join(grok, '..', 'state.json'), JSON.stringify({ harness: 'grok', workspace: FIXTURE_CWD }));
      fakeWatcher.emit('add', grok);
      await vi.advanceTimersByTimeAsync(25);
      await eventually(() => expect(missingHarnesses()?.missing.map(({ harness }) => harness).sort()).toEqual(['grok', 'muse']));

      failing = false;
      fakeWatcher.emit('change', muse);
      fakeWatcher.emit('unlink', grok);
      await vi.advanceTimersByTimeAsync(25);
      await eventually(() => expect(missingHarnesses()).toBeNull());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names what is not indexed yet while low-data mode holds the sweep (PAN-2649)', async () => {
    const home = emptyRoot();
    vi.stubEnv('HOME', home);
    vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    try {
      const codex = writeTranscript('codex-rollout-jsonl', home, 'conv-codex', TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].user('words'));
      mocks.runDashboardDbJob.mockImplementation(async () => ({ available: true, value: { pruned: 0, withoutCursor: [codex] } }));
      watcher = new ConversationSearchWatcher({ config: config(), debounceMs: 25, watchFactory: () => new FakeWatcher(), log: { log: vi.fn(), warn: vi.fn() } });
      watcher.start();
      await eventually(() => expect(missingHarnesses()?.text).toBe('Not fully searched: Codex (1 of 1 conversations still being indexed).'));
      expect(jobs('indexConversationFile')).toEqual([]);
    } finally {
      resetDataModeForTests();
      vi.unstubAllEnvs();
    }
  });
});
