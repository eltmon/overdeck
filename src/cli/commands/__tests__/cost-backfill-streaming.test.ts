/**
 * End-to-end `pan cost backfill --write` against a cost log readFileSync
 * cannot load (PAN-6090). node:fs's readFileSync is mocked to throw on the
 * cost log so a regression back to readFileSync anywhere in the archive
 * path fails loudly instead of silently passing on a small fixture.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { throwOnCostLog } = vi.hoisted(() => ({
  throwOnCostLog: (actual: typeof import('node:fs')) => ({
    ...actual,
    readFileSync: vi.fn((p: unknown, ...rest: unknown[]) => {
      if (/[\\/]costs[\\/]events\.jsonl$/.test(String(p))) throw new Error('readFileSync on the cost log');
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }),
  }),
}));
vi.mock('node:fs', async (importOriginal) => throwOnCostLog(await importOriginal()));
vi.mock('fs', async (importOriginal) => throwOnCostLog(await importOriginal()));

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const originalCodexHome = process.env.CODEX_HOME;

const TRANSCRIPT_REQUEST_ID = 'req-pan-2389-backfill-1';

function writeTranscript(home: string): void {
  const projectDir = join(home, '.claude', 'projects', '-home-eltmon-Projects-overdeck-workspaces-feature-pan-2389');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, '11111111-1111-4111-8111-111111111111.jsonl'),
    JSON.stringify({
      type: 'assistant',
      requestId: TRANSCRIPT_REQUEST_ID,
      timestamp: '2026-06-17T12:34:56Z',
      message: {
        model: 'claude-sonnet-4-6',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 100,
        },
      },
    }) + '\n',
  );
}

/** Case A: the archive holds one unrelated line, not this transcript's request. */
function makeFixtureHomeWithUnrelatedLine(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-cost-backfill-streaming-'));
  const costsDir = join(home, '.overdeck', 'costs');
  mkdirSync(join(costsDir, 'state'), { recursive: true });
  writeFileSync(join(costsDir, 'events.jsonl'), '{"existing":true}\n');
  writeTranscript(home);
  return home;
}

/** Case B: the archive already holds this transcript's requestId. */
function makeFixtureHomeWithExistingArchiveEntry(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-cost-backfill-streaming-'));
  const costsDir = join(home, '.overdeck', 'costs');
  mkdirSync(join(costsDir, 'state'), { recursive: true });
  const archived = {
    ts: '2026-06-17T12:34:56.000Z',
    type: 'cost',
    agentId: 'agent-pan-2389',
    issueId: 'PAN-2389',
    sessionType: 'implementation',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    input: 1000,
    output: 500,
    cacheRead: 200,
    cacheWrite: 100,
    cost: 0.01,
    requestId: TRANSCRIPT_REQUEST_ID,
  };
  writeFileSync(join(costsDir, 'events.jsonl'), `${JSON.stringify(archived)}\n`);
  writeTranscript(home);
  return home;
}

async function loadBackfill(home: string) {
  vi.resetModules();
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  process.env.CODEX_HOME = join(home, '.codex');
  const infra = await import('../../../lib/overdeck/infra.js');
  const cost = await import('../cost.js');
  infra.getOverdeckDatabase();
  return { ...cost, closeOverdeckDatabase: infra.closeOverdeckDatabase };
}

function logPath(home: string): string {
  return join(home, '.overdeck', 'costs', 'events.jsonl');
}

async function scanLines(path: string): Promise<string[]> {
  const { scanJsonlLinesSync } = await import('../../../lib/costs/jsonl-line-scan.js');
  const lines: string[] = [];
  scanJsonlLinesSync(path, { includeTrailingLine: true, visitor: (line) => { lines.push(line); } });
  return lines;
}

describe('pan cost backfill --write against an unreadable-as-string log (PAN-6090)', () => {
  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    vi.restoreAllMocks();
  });

  it('shows the mocked readFileSync throws on the cost log, proving the mock intercepts', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-cost-backfill-streaming-mock-check-'));
    try {
      mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
      writeFileSync(logPath(home), '');
      const { readFileSync } = await import('node:fs');
      expect(() => readFileSync(logPath(home), 'utf8')).toThrow('readFileSync on the cost log');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('Case A: imports the transcript event and appends exactly one new archive line', async () => {
    const home = makeFixtureHomeWithUnrelatedLine();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const summaries = await runCostBackfill({ write: true });
      closeOverdeckDatabase();

      expect(summaries[0]).toMatchObject({ source: 'claude', eventsImported: 1, errors: 0 });

      const lines = await scanLines(logPath(home));
      expect(lines).toHaveLength(2);
      expect((JSON.parse(lines[1]) as { requestId: string }).requestId).toBe(TRANSCRIPT_REQUEST_ID);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('Case B: leaves the archive at one line but still imports the DB row', async () => {
    const home = makeFixtureHomeWithExistingArchiveEntry();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      await runCostBackfill({ write: true });
      const rows = infra.getOverdeckDatabase()
        .prepare('SELECT request_id FROM cost_events WHERE request_id = ?')
        .all(TRANSCRIPT_REQUEST_ID) as Array<{ request_id: string }>;
      closeOverdeckDatabase();

      const lines = await scanLines(logPath(home));
      expect(lines).toHaveLength(1);
      expect(rows).toEqual([{ request_id: TRANSCRIPT_REQUEST_ID }]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
