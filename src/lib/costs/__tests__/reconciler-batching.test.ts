/**
 * The Claude reconciler and reconcilePiTranscripts write in paced batches
 * (PAN-6109): 1,000-row transactions, one batch call for a pi collection, and
 * a rerun after an interrupted write leaves exactly one row and one archive
 * line per event.
 *
 * DbLive resolves the database path at module load, so each test sets HOME and
 * OVERDECK_HOME before a vi.resetModules() dynamic import.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const EVENT_COUNT = 2500;

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-reconciler-batching-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  return home;
}

function writeClaudeTranscript(home: string): void {
  const projectDir = join(home, '.claude', 'projects', '-home-eltmon-Projects-overdeck-workspaces-feature-pan-6109');
  mkdirSync(projectDir, { recursive: true });
  const lines = Array.from({ length: EVENT_COUNT }, (_, i) => JSON.stringify({
    type: 'assistant',
    requestId: `req-pan-6109-batch-${i}`,
    timestamp: new Date(Date.UTC(2026, 11, 5, 17, 0, 0) + i * 1000).toISOString(),
    message: {
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }));
  writeFileSync(join(projectDir, '22222222-2222-4222-8222-222222222222.jsonl'), `${lines.join('\n')}\n`);
}

function writePiSession(home: string, count: number): void {
  const agentDir = join(home, '.overdeck', 'agents', 'agent-pan-6109');
  mkdirSync(agentDir, { recursive: true });
  const rows = [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-session-6109', timestamp: '2026-12-05T17:00:00.000Z' }),
    ...Array.from({ length: count }, (_, i) => JSON.stringify({
      type: 'message',
      id: `msg-${i}`,
      parentId: null,
      timestamp: new Date(Date.UTC(2026, 11, 5, 17, 0, 1) + i * 1000).toISOString(),
      message: {
        role: 'assistant',
        provider: 'zai',
        model: 'glm-5.2',
        responseId: `pi-resp-6109-${i}`,
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    })),
  ];
  writeFileSync(join(agentDir, 'pi-session-6109.jsonl'), `${rows.join('\n')}\n`);
}

async function loadReconciler(home: string) {
  vi.resetModules();
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  const infra = await import('../../overdeck/infra.js');
  const reconciler = await import('../reconciler.js');
  const batch = await import('../../overdeck/cost-batch.js');
  infra.getOverdeckDatabase();
  const countRows = (where: string) => Number(infra.getOverdeckDatabase()
    .prepare(`SELECT COUNT(*) AS n FROM cost_events WHERE ${where}`)
    .get<{ n: number }>()!.n);
  return { ...reconciler, createCostWritePacer: batch.createCostWritePacer, closeOverdeckDatabase: infra.closeOverdeckDatabase, countRows };
}

function archiveRequestIds(home: string, prefix: string): string[] {
  const path = join(home, '.overdeck', 'costs', 'events.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { requestId?: string }).requestId ?? '')
    .filter((id) => id.startsWith(prefix));
}

describe('reconciler batching (PAN-6109)', () => {
  let home: string | null = null;

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    vi.restoreAllMocks();
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });

  it('imports a 2,500-event Claude transcript in exactly 3 transactions with a frozen clock', async () => {
    home = makeHome();
    writeClaudeTranscript(home);
    const { reconcile, createCostWritePacer, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    const pacer = createCostWritePacer({ now: () => 0, sleep: async () => {} });
    const afterCommit = vi.spyOn(pacer, 'afterCommit');

    const result = await reconcile({ includePi: false, pacer });
    const rows = countRows(`request_id LIKE 'req-pan-6109-batch-%'`);
    closeOverdeckDatabase();

    expect(result.errors).toEqual([]);
    expect(result.eventsImported).toBe(EVENT_COUNT);
    expect(afterCommit.mock.calls.map(([commit]) => commit.inserted)).toEqual([1000, 1000, 500]);
    expect(rows).toBe(EVENT_COUNT);
  });

  it('resumes after an interrupted write with exactly one row and one archive line per event', async () => {
    home = makeHome();
    writeClaudeTranscript(home);
    const { reconcile, createCostWritePacer, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    let t = 0;
    const interrupting = createCostWritePacer({
      maxLockHoldMs: 1,
      now: () => (t += 1),
      sleep: async () => { throw new Error('interrupted after the first commit'); },
    });

    const first = await reconcile({ includePi: false, pacer: interrupting });
    const afterInterrupt = countRows(`request_id LIKE 'req-pan-6109-batch-%'`);
    const second = await reconcile({ includePi: false, pacer: createCostWritePacer({ sleep: async () => {} }) });
    const rows = countRows(`request_id LIKE 'req-pan-6109-batch-%'`);
    closeOverdeckDatabase();

    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]!.error).toContain('interrupted after the first commit');
    expect(afterInterrupt).toBeGreaterThan(0);
    expect(afterInterrupt).toBeLessThan(EVENT_COUNT);
    expect(second.errors).toEqual([]);
    expect(second.eventsImported).toBe(EVENT_COUNT - afterInterrupt);
    expect(rows).toBe(EVENT_COUNT);
    const archived = archiveRequestIds(home, 'req-pan-6109-batch-');
    expect(archived).toHaveLength(EVENT_COUNT);
    expect(new Set(archived).size).toBe(EVENT_COUNT);
  });

  it('reconcilePiTranscripts writes a whole pi collection as one batch', async () => {
    home = makeHome();
    writePiSession(home, 5);
    const { reconcilePiTranscripts, createCostWritePacer, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    const pacer = createCostWritePacer({ now: () => 0, sleep: async () => {} });
    const afterCommit = vi.spyOn(pacer, 'afterCommit');

    const result = await reconcilePiTranscripts({ pacer });
    const rows = countRows(`request_id LIKE 'pi-resp-6109-%'`);
    const verdictPath = join(home, '.overdeck', 'agents', 'agent-pan-6109', 'pi-session-6109.jsonl');
    const verdictRow = (await import('../../overdeck/infra.js')).getOverdeckDatabase()
      .prepare('SELECT verdict FROM cost_reconcile_file_state WHERE path = ?')
      .get<{ verdict: string }>(verdictPath);
    closeOverdeckDatabase();

    expect(result.eventsImported).toBe(5);
    // One recordAll call for the collection: one transaction, not one per event.
    expect(afterCommit.mock.calls.map(([commit]) => commit.inserted)).toEqual([5]);
    expect(rows).toBe(5);
    // PAN-6484: recordFileReconcileStates writes every collected verdict in one transaction.
    expect(verdictRow).toEqual({ verdict: 'imported' });
  });
});
