/**
 * PAN-6442: CostWriter.reconcile({ source: 'ohmypi' }) skips a session file whose
 * recorded state still matches its stat, records no verdict for an unreadable
 * file (so it is retried), and walks only the named agents when agentIds is given.
 * Real files and a temp overdeck.db; only the oh-my-pi parser is mocked.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';

vi.mock('../../cost-parsers/ohmypi-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cost-parsers/ohmypi-parser.js')>();
  return { ...actual, parseOhmypiSessionCostResultSync: vi.fn() };
});

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import { parseOhmypiSessionCostResultSync } from '../../cost-parsers/ohmypi-parser.js';
import { CostArchive, EventBus } from '../infra.js';
import { CostWriter, CostWriterLive } from '../cost.js';

function makeWriterLayer(odb: OverdeckTestDb) {
  const busLayer = Layer.succeed(EventBus, EventBus.of({
    emit: () => Effect.sync(() => 0),
    readFrom: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    stream: undefined as never,
  }));
  const archiveLayer = Layer.succeed(CostArchive, CostArchive.of({ append: () => Effect.sync(() => undefined), appendMany: () => Effect.sync(() => undefined) }));
  return CostWriterLive.pipe(Layer.provide(odb.dbLayer), Layer.provide(busLayer), Layer.provide(archiveLayer));
}

function usageEvent(sessionFile: string) {
  return {
    requestId: `ohmypi:${sessionFile}:e1`,
    timestamp: '2026-12-01T12:00:00Z',
    sessionId: 'sess-6442',
    sessionFile,
    provider: 'custom',
    model: 'kimi-k2.7-code',
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.001,
  };
}

function addSession(home: string, agentId: string): string {
  const dir = join(home, 'agents', agentId, 'sessions');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, '{"type":"session"}\n');
  return file;
}

describe('CostWriter.reconcile — ohmypi skip cache (PAN-6442)', () => {
  let odb: OverdeckTestDb;

  const reconcile = (opts: { agentIds?: readonly string[] } = {}) => Effect.runPromise(
    CostWriter.use((w) => w.reconcile({ source: 'ohmypi', ...opts })).pipe(Effect.provide(makeWriterLayer(odb))),
  );
  const parsedFiles = () => vi.mocked(parseOhmypiSessionCostResultSync).mock.calls.map(([file]) => file);

  beforeEach(() => {
    odb = setupOverdeckTestDb();
    vi.mocked(parseOhmypiSessionCostResultSync).mockImplementation((file) => ({ ok: true, usageEvents: [usageEvent(file)] }));
  });

  afterEach(() => {
    vi.mocked(parseOhmypiSessionCostResultSync).mockReset();
    teardownOverdeckTestDb(odb);
  });

  it('ohmypi reconcile skips an unchanged session file on the second run', async () => {
    const file = addSession(odb.home, 'agent-pan-6442');

    const first = await reconcile();
    expect(first).toMatchObject({ imported: 1, cacheSkipped: 0, sessionsScanned: 1 });
    vi.mocked(parseOhmypiSessionCostResultSync).mockClear();

    const second = await reconcile();

    expect(second).toMatchObject({ imported: 0, cacheSkipped: 1, sessionsScanned: 1 });
    expect(parsedFiles()).not.toContain(file);
  });

  it('an unreadable session file records no verdict', async () => {
    const file = addSession(odb.home, 'agent-pan-6442');
    vi.mocked(parseOhmypiSessionCostResultSync).mockReturnValue({ ok: false, reason: 'unreadable' });

    const result = await reconcile();

    expect(result.skipped).toEqual([{ file, reason: 'unreadable' }]);
    expect(odb.raw().prepare('SELECT COUNT(*) AS n FROM cost_reconcile_file_state WHERE path = ?').get(file)).toEqual({ n: 0 });
  });

  it('agentIds limits ohmypi roots', async () => {
    const wanted = addSession(odb.home, 'agent-pan-6442');
    addSession(odb.home, 'agent-pan-9999');

    const result = await reconcile({ agentIds: ['agent-pan-6442'] });

    expect(result).toMatchObject({ sessionsScanned: 1, imported: 1 });
    expect(parsedFiles()).toEqual([wanted]);
  });
});
