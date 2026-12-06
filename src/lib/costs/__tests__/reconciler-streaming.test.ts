/**
 * PAN-6212 WI-5: the top-level Claude transcript scan now streams each file
 * through reconcileClaudeTranscriptFile instead of readNewBytes. DbLive
 * resolves the database path at module load, so each test sets HOME and
 * OVERDECK_HOME before a vi.resetModules() dynamic import, as
 * reconciler-batching.test.ts does.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const PROJECT_DIR_NAME = '-home-eltmon-Projects-overdeck-workspaces-feature-pan-6212';

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-reconciler-streaming-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  return home;
}

function projectDir(home: string): string {
  const dir = join(home, '.claude', 'projects', PROJECT_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function assistantLine(requestId: string, i: number): string {
  return JSON.stringify({
    type: 'assistant',
    requestId,
    timestamp: new Date(Date.UTC(2026, 11, 6, 17, 0, 0) + i * 1000).toISOString(),
    message: {
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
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

describe('reconciler top-level streaming (PAN-6212 WI-5)', () => {
  let home: string | null = null;

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    vi.restoreAllMocks();
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });

  it('imports three events from a transcript with three assistant lines and one user line', async () => {
    home = makeHome();
    const dir = projectDir(home);
    const lines = [
      assistantLine('req-stream-1', 0),
      assistantLine('req-stream-2', 1),
      JSON.stringify({ type: 'user' }),
      assistantLine('req-stream-3', 2),
    ];
    writeFileSync(join(dir, '33333333-3333-4333-8333-333333333333.jsonl'), `${lines.join('\n')}\n`);

    const { reconcile, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    const result = await reconcile({ includePi: false });
    const rows = countRows(`request_id LIKE 'req-stream-%'`);
    closeOverdeckDatabase();

    expect(result.errors).toEqual([]);
    expect(result.eventsImported).toBe(3);
    expect(rows).toBe(3);
  });

  it('imports 2 of 3 when the last line lacks a newline, then the third once it is appended', async () => {
    home = makeHome();
    const dir = projectDir(home);
    const path = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const complete = [assistantLine('req-partial-1', 0), assistantLine('req-partial-2', 1)].map((l) => `${l}\n`).join('');
    const partial = assistantLine('req-partial-3', 2);
    writeFileSync(path, complete + partial);

    const { reconcile, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    const first = await reconcile({ includePi: false });
    expect(first.eventsImported).toBe(2);

    appendFileSync(path, '\n');
    const second = await reconcile({ includePi: false });
    const rows = countRows(`request_id LIKE 'req-partial-%'`);
    closeOverdeckDatabase();

    expect(second.eventsImported).toBe(1);
    expect(second.cacheSkipped).toBe(0);
    expect(rows).toBe(3);
  });

  it('reports cacheSkipped 1 and eventsImported 0 on a rerun of an unchanged complete file', async () => {
    home = makeHome();
    const dir = projectDir(home);
    const path = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    writeFileSync(path, `${assistantLine('req-rerun-1', 0)}\n`);

    const { reconcile, closeOverdeckDatabase } = await loadReconciler(home);
    const first = await reconcile({ includePi: false });
    expect(first.eventsImported).toBe(1);

    const second = await reconcile({ includePi: false });
    closeOverdeckDatabase();

    expect(second.cacheSkipped).toBe(1);
    expect(second.eventsImported).toBe(0);
  });

  it('counts the batch committed before a later batch fails (FR-12)', async () => {
    home = makeHome();
    const dir = projectDir(home);
    const lines = Array.from({ length: 2500 }, (_, i) => assistantLine(`req-partial-fail-${i}`, i));
    writeFileSync(join(dir, '66666666-6666-4666-8666-666666666666.jsonl'), `${lines.join('\n')}\n`);

    const { reconcile, createCostWritePacer, closeOverdeckDatabase } = await loadReconciler(home);
    const pacer = createCostWritePacer({ now: () => 0, sleep: async () => {} });
    const realAfterCommit = pacer.afterCommit.bind(pacer);
    const afterCommit = vi.spyOn(pacer, 'afterCommit');
    afterCommit.mockImplementationOnce((commit) => realAfterCommit(commit));
    afterCommit.mockImplementationOnce(async () => {
      throw new Error('afterCommit failed on the second batch');
    });

    const result = await reconcile({ includePi: false, pacer });
    closeOverdeckDatabase();

    expect(result.errors).toHaveLength(1);
    expect(result.eventsImported).toBe(1000);
  });
});
