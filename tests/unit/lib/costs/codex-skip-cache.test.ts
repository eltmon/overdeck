import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/cost-parsers/codex-parser.js', () => ({
  parseCodexSessionCostEventsWithMeta: vi.fn(),
  parseCodexSession: vi.fn(() => null),
}));

import { parseCodexSessionCostEventsWithMeta } from '../../../../src/lib/cost-parsers/codex-parser.js';
import { collectCodexCostEvents } from '../../../../src/lib/costs/codex-collector.js';
import { CostWriter, CostWriterLive } from '../../../../src/lib/overdeck/cost.js';
import {
  closeOverdeckDatabase,
  CostArchiveLive,
  EventBusLive,
  getOverdeckDatabase,
  makeDbLive,
} from '../../../../src/lib/overdeck/infra.js';

let testHome: string;
let sessionFile: string;

function makeLayer() {
  const dbLayer = makeDbLive(join(testHome, 'overdeck.db'));
  return CostWriterLive.pipe(Layer.provide(Layer.mergeAll(
    dbLayer,
    EventBusLive.pipe(Layer.provide(dbLayer)),
    CostArchiveLive,
  )));
}

function usageEvent() {
  return {
    requestId: 'codex:sess-1:0',
    timestamp: '2026-08-16T10:00:00Z',
    sessionId: 'sess-1',
    provider: 'openai',
    model: 'gpt-5.5',
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.001,
  };
}

async function reconcile() {
  return Effect.runPromise(
    CostWriter.use((writer) => writer.reconcile({ source: 'codex' })).pipe(
      Effect.provide(makeLayer()),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  testHome = mkdtempSync(join(tmpdir(), 'pan-3743-codex-cache-'));
  process.env.OVERDECK_HOME = testHome;
  const sessionDir = join(testHome, 'agents', 'agent-pan-3743', 'codex-home', 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  sessionFile = join(sessionDir, 'rollout.jsonl');
  writeFileSync(sessionFile, '{}\n');
  getOverdeckDatabase();
  closeOverdeckDatabase();
  vi.mocked(parseCodexSessionCostEventsWithMeta).mockReturnValue({ events: [usageEvent()] });
});

afterEach(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('the issue of a codex agent', () => {
  it('reads it from the name of a dashed agent, a Rally agent and a council worker (PAN-6605, PAN-7669)', async () => {
    const expected = { 'agent-pan-3743': 'PAN-3743', 'agent-us100-review': 'US100', 'agent-council_overdeck-worker-1': 'COUNCIL_OVERDECK' };
    for (const name of Object.keys(expected)) {
      const dir = join(testHome, 'agents', name, 'codex-home', 'sessions');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'rollout.jsonl'), '{}\n');
    }
    const { events } = await collectCodexCostEvents({ agentIds: Object.keys(expected) });
    expect(Object.fromEntries(events.map((event) => [event.agentId, event.issueId]))).toEqual(expected);
  });
});

describe('codex reconcile skip cache', () => {
  it('does not parse or emit per-file skip logs for an unchanged cached file', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const first = await reconcile();
    const second = await reconcile();

    expect(first).toMatchObject({ sessionsScanned: 1, cacheSkipped: 0 });
    expect(second).toMatchObject({ sessionsScanned: 1, cacheSkipped: 1 });
    expect(parseCodexSessionCostEventsWithMeta).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('[cost-reconcile] skipped'));
  });

  it('re-parses a cached file after its mtime changes', async () => {
    await reconcile();
    const changed = new Date(Date.now() + 10_000);
    utimesSync(sessionFile, changed, changed);

    const result = await reconcile();

    expect(result.cacheSkipped).toBe(0);
    expect(parseCodexSessionCostEventsWithMeta).toHaveBeenCalledTimes(2);
  });

  it('does not cache parse failures', async () => {
    vi.mocked(parseCodexSessionCostEventsWithMeta).mockImplementation(() => {
      throw new Error('broken transcript');
    });

    await reconcile();
    await reconcile();

    expect(parseCodexSessionCostEventsWithMeta).toHaveBeenCalledTimes(2);
  });

  it('a codex-global file is parsed exactly once', async () => {
    const globalRoot = join(testHome, 'codex-global-sessions');
    mkdirSync(globalRoot, { recursive: true });
    const globalFile = join(globalRoot, 'rollout-global.jsonl');
    writeFileSync(globalFile, '{}\n');
    vi.mocked(parseCodexSessionCostEventsWithMeta).mockImplementation((file) => (
      file === globalFile
        ? { events: [{ ...usageEvent(), requestId: 'codex:global:0' }], cwd: '/repo/workspaces/feature-pan-777' }
        : { events: [usageEvent()] }
    ));

    const result = await collectCodexCostEvents({ extraRoots: [globalRoot] });

    expect(vi.mocked(parseCodexSessionCostEventsWithMeta).mock.calls.filter(([file]) => file === globalFile)).toHaveLength(1);
    expect(result.events.find((event) => event.sourceFile === globalFile)).toMatchObject({
      issueId: 'PAN-777', agentId: 'codex-global',
    });
  });

  it('agentIds limits the walk and ignores extraRoots', async () => {
    const otherDir = join(testHome, 'agents', 'agent-pan-9999', 'codex-home', 'sessions');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'rollout.jsonl'), '{}\n');
    const globalRoot = join(testHome, 'codex-global-sessions');
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(join(globalRoot, 'rollout-global.jsonl'), '{}\n');

    const result = await collectCodexCostEvents({ agentIds: ['agent-pan-3743'], extraRoots: [globalRoot] });

    expect(result.stats.scanned).toBe(1);
    expect(vi.mocked(parseCodexSessionCostEventsWithMeta).mock.calls.map(([file]) => file)).toEqual([sessionFile]);
    expect(result.verdicts).toEqual([expect.objectContaining({ path: sessionFile, byteOffset: 3 })]);
  });

  describe('batched flushing (PAN-6484)', () => {
    /** Three more agent rollout files beside the beforeEach fixture's. */
    function makeExtraRollouts(count: number): string[] {
      return Array.from({ length: count }, (_, index) => {
        const dir = join(testHome, 'agents', `agent-pan-640${index}`, 'codex-home', 'sessions');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'rollout.jsonl');
        writeFileSync(file, '{}\n');
        return file;
      });
    }

    it('Given three changed rollouts with one usage event each and maxEvents 10, maxVerdicts 10, when collectCodexCostEvents runs, then onBatch receives exactly one batch with 3 events and 3 verdicts', async () => {
      const files = makeExtraRollouts(3);
      vi.mocked(parseCodexSessionCostEventsWithMeta).mockImplementation((file) => ({
        events: [{ ...usageEvent(), requestId: `codex:${file}:0` }],
      }));
      const onBatch = vi.fn(async () => {});

      await collectCodexCostEvents({ agentIds: ['agent-pan-6400', 'agent-pan-6401', 'agent-pan-6402'], maxEvents: 10, maxVerdicts: 10, onBatch });

      expect(onBatch).toHaveBeenCalledTimes(1);
      const batch = onBatch.mock.calls[0]![0] as { events: unknown[]; verdicts: unknown[] };
      expect(batch.events).toHaveLength(3);
      expect(batch.verdicts).toHaveLength(3);
      expect(files).toHaveLength(3);
    });

    it('Given three no-usage rollouts and maxVerdicts 2, when collectCodexCostEvents runs, then onBatch receives verdict batches of sizes [2, 1]', async () => {
      makeExtraRollouts(3);
      vi.mocked(parseCodexSessionCostEventsWithMeta).mockReturnValue({ events: [] });
      const onBatch = vi.fn(async () => {});

      await collectCodexCostEvents({ agentIds: ['agent-pan-6400', 'agent-pan-6401', 'agent-pan-6402'], maxVerdicts: 2, onBatch });

      expect(onBatch).toHaveBeenCalledTimes(2);
      const sizes = onBatch.mock.calls.map(([batch]) => (batch as { verdicts: unknown[] }).verdicts.length);
      expect(sizes).toEqual([2, 1]);
    });

    it('keeps an earlier pending batch when a later candidate cannot be statted (PAN-6484 CodeRabbit)', async () => {
      const [firstFile] = makeExtraRollouts(1);
      vi.mocked(parseCodexSessionCostEventsWithMeta).mockImplementation(() => ({
        events: [{ ...usageEvent(), requestId: 'codex:a:0' }],
      }));
      // 'agent-pan-9999' sorts after 'agent-pan-6400', so this dangling symlink
      // is processed after firstFile's event and verdict are already buffered
      // (below both thresholds, so maybeFlush has not flushed them yet).
      const danglingDir = join(testHome, 'agents', 'agent-pan-9999', 'codex-home', 'sessions');
      mkdirSync(danglingDir, { recursive: true });
      const danglingLink = join(danglingDir, 'rollout.jsonl');
      symlinkSync(join(danglingDir, 'does-not-exist.jsonl'), danglingLink);

      const result = await collectCodexCostEvents({ agentIds: ['agent-pan-6400', 'agent-pan-9999'] });

      expect(firstFile).toBeDefined();
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({ requestId: 'codex:a:0' });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(danglingLink);
    });
  });
});
