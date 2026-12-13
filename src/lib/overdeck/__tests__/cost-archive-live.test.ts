/**
 * CostArchiveLive dedup through the on-disk archive key index (PAN-6437),
 * and the streaming regression it keeps (PAN-6090).
 *
 * node:fs's readFileSync is mocked to throw on the cost log so a
 * regression back to readFileSync fails loudly instead of silently
 * passing on a small fixture.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { throwOnCostLog, costLogAppends, afterCostLogAppend } = vi.hoisted(() => {
  // Shared across vi.resetModules() re-imports: every appendFileSync on the cost log lands here.
  const costLogAppends: string[] = [];
  // PAN-6461: a test can act right after a real cost-log append (runs once, then clears).
  const afterCostLogAppend: { fn: (() => void) | null } = { fn: null };
  return {
    costLogAppends,
    afterCostLogAppend,
    throwOnCostLog: (actual: typeof import('node:fs')) => ({
      ...actual,
      readFileSync: vi.fn((p: unknown, ...rest: unknown[]) => {
        if (/[\\/]costs[\\/]events\.jsonl$/.test(String(p))) throw new Error('readFileSync on the cost log');
        return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
      }),
      appendFileSync: vi.fn((p: unknown, data: unknown, ...rest: unknown[]) => {
        const costLog = /[\\/]costs[\\/]events\.jsonl$/.test(String(p));
        if (costLog) costLogAppends.push(String(data));
        const result = (actual.appendFileSync as (...a: unknown[]) => unknown)(p, data, ...rest);
        const after = costLog ? afterCostLogAppend.fn : null;
        if (after) {
          afterCostLogAppend.fn = null;
          after();
        }
        return result;
      }),
    }),
  };
});
vi.mock('node:fs', async (importOriginal) => throwOnCostLog(await importOriginal()));
vi.mock('fs', async (importOriginal) => throwOnCostLog(await importOriginal()));

function makeRequestEvent(requestId: string) {
  return {
    ts: new Date().toISOString(),
    type: 'cost',
    agentId: 'agent-pan-6090',
    issueId: 'PAN-6090',
    sessionType: 'implementation',
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.01,
    requestId,
  };
}

describe('CostArchiveLive archive key index (PAN-6090, PAN-6437)', () => {
  let originalOverdeckHome: string | undefined;
  let home: string;

  beforeEach(() => {
    originalOverdeckHome = process.env.OVERDECK_HOME;
    home = mkdtempSync(join(tmpdir(), 'cost-archive-live-'));
    process.env.OVERDECK_HOME = home;
    mkdirSync(join(home, 'costs'), { recursive: true });
    vi.resetModules();
    costLogAppends.length = 0;
    afterCostLogAppend.fn = null;
  });

  afterEach(() => {
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(home, { recursive: true, force: true });
  });

  function logPath(): string {
    return join(home, 'costs', 'events.jsonl');
  }

  // infra.js and effect are both re-imported after vi.resetModules() so that
  // Effect.gen/Effect.provide and the CostArchive tag come from the same
  // module instance as CostArchiveLive's own Context.Service identity.
  async function appendViaArchive(event: ReturnType<typeof makeRequestEvent>) {
    const { CostArchive, CostArchiveLive } = await import('../infra.js');
    const { Effect } = await import('effect');
    await Effect.runPromise(
      Effect.gen(function* () {
        const archive = yield* CostArchive;
        yield* archive.append(event);
      }).pipe(Effect.provide(CostArchiveLive)),
    );
  }

  it('shows the mocked readFileSync throws on the cost log, proving the mock intercepts', async () => {
    const { readFileSync } = await import('node:fs');
    writeFileSync(logPath(), '');
    expect(() => readFileSync(logPath(), 'utf8')).toThrow('readFileSync on the cost log');
  });

  it('leaves the file byte-identical when re-appending req-1 and an unterminated req-2 line', async () => {
    const req1 = makeRequestEvent('req-1');
    const req2 = makeRequestEvent('req-2');
    const initial = `${JSON.stringify(req1)}\n${JSON.stringify(req2)}`; // unterminated trailing line
    writeFileSync(logPath(), initial);

    await appendViaArchive(req1);
    await appendViaArchive(req2);

    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    expect(realFs.readFileSync(logPath(), 'utf8')).toBe(initial);
  });

  it('terminates an unterminated last line before appending req-3 (PAN-6461)', async () => {
    const req1 = makeRequestEvent('req-1');
    const req2 = makeRequestEvent('req-2');
    const initial = `${JSON.stringify(req1)}\n${JSON.stringify(req2)}`; // unterminated trailing line
    writeFileSync(logPath(), initial);

    const req3 = makeRequestEvent('req-3');
    await appendViaArchive(req3);

    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const content = realFs.readFileSync(logPath(), 'utf8');
    expect(content).toBe(`${initial}\n${JSON.stringify(req3)}\n`);
    const ids = content.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { requestId: string }).requestId);
    expect(ids).toEqual(['req-1', 'req-2', 'req-3']);
  });

  it('an event appended after an unterminated line stays parseable and deduped after reopen (PAN-6461)', async () => {
    const req1 = makeRequestEvent('req-1');
    const req2 = makeRequestEvent('req-2');
    writeFileSync(logPath(), `${JSON.stringify(req1)}\n${JSON.stringify(req2)}`);
    const req3 = makeRequestEvent('req-3');

    await appendViaArchive(req3);
    vi.resetModules();
    await appendViaArchive(req3);

    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const ids = realFs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean)
      .map((l) => (JSON.parse(l) as { requestId: string }).requestId);
    expect(ids).toEqual(['req-1', 'req-2', 'req-3']);
    expect(costLogAppends).toHaveLength(1);
  });

  async function appendManyViaArchive(events: ReadonlyArray<ReturnType<typeof makeRequestEvent>>) {
    const { CostArchive, CostArchiveLive } = await import('../infra.js');
    const { Effect } = await import('effect');
    await Effect.runPromise(
      Effect.gen(function* () {
        const archive = yield* CostArchive;
        yield* archive.appendMany(events);
      }).pipe(Effect.provide(CostArchiveLive)),
    );
  }

  async function readLog(): Promise<string> {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    return realFs.readFileSync(logPath(), 'utf8');
  }

  it('appendMany writes 3 new events plus 1 repeated in the same call as 3 lines with one appendFileSync (PAN-6109)', async () => {
    writeFileSync(logPath(), '');
    const events = ['req-a', 'req-b', 'req-c', 'req-a'].map(makeRequestEvent);

    await appendManyViaArchive(events);

    const lines = (await readLog()).split('\n').filter(Boolean);
    expect(lines.map((line) => (JSON.parse(line) as { requestId: string }).requestId)).toEqual(['req-a', 'req-b', 'req-c']);
    expect(costLogAppends).toHaveLength(1);
  });

  it('appendMany of events whose keys are already in the log writes nothing and makes no appendFileSync call (PAN-6109)', async () => {
    const initial = `${JSON.stringify(makeRequestEvent('req-1'))}\n${JSON.stringify(makeRequestEvent('req-2'))}\n`;
    writeFileSync(logPath(), initial);

    await appendManyViaArchive([makeRequestEvent('req-1'), makeRequestEvent('req-2')]);

    expect(await readLog()).toBe(initial);
    expect(costLogAppends).toHaveLength(0);
  });

  it('append of a new key into a missing log creates it with exactly one line (PAN-6109)', async () => {
    await appendViaArchive(makeRequestEvent('req-new'));

    const content = await readLog();
    expect(content.endsWith('\n')).toBe(true);
    const lines = content.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { requestId: string }).requestId).toBe('req-new');
    expect(costLogAppends).toHaveLength(1);
  });

  function requestLines(content: string, requestId: string): number {
    return content.split('\n').filter(Boolean).filter((line) => (JSON.parse(line) as { requestId: string }).requestId === requestId).length;
  }

  it('a second process-level layer instance dedups against keys a first instance appended (PAN-6437)', async () => {
    await appendViaArchive(makeRequestEvent('req-shared'));
    vi.resetModules();

    await appendViaArchive(makeRequestEvent('req-shared'));

    expect(requestLines(await readLog(), 'req-shared')).toBe(1);
    expect(costLogAppends).toHaveLength(1);
  });

  it('an event appended by an outside writer between appends is still deduped (PAN-6437)', async () => {
    await appendViaArchive(makeRequestEvent('req-a'));
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    realFs.appendFileSync(logPath(), `${JSON.stringify(makeRequestEvent('req-b'))}\n`);

    await appendViaArchive(makeRequestEvent('req-b'));

    const content = await readLog();
    expect(requestLines(content, 'req-a')).toBe(1);
    expect(requestLines(content, 'req-b')).toBe(1);
  });

  it('an event is archived again after events.jsonl is deleted between appends (PAN-6437)', async () => {
    await appendViaArchive(makeRequestEvent('req-a'));
    rmSync(logPath());

    await appendViaArchive(makeRequestEvent('req-a'));

    expect(requestLines(await readLog(), 'req-a')).toBe(1);
    expect(costLogAppends).toHaveLength(2);
  });
  it('replays the append when the archive is replaced between appendFileSync and recordAppended (PAN-6461)', async () => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    writeFileSync(logPath(), '');
    afterCostLogAppend.fn = () => {
      const replacement = `${logPath()}.new`;
      realFs.writeFileSync(replacement, '');
      realFs.renameSync(replacement, logPath());
    };

    await appendViaArchive(makeRequestEvent('req-replay'));

    const lines = realFs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean);
    expect(lines.map((l) => (JSON.parse(l) as { requestId: string }).requestId)).toEqual(['req-replay']);
    expect(costLogAppends).toHaveLength(2);

    await appendViaArchive(makeRequestEvent('req-replay'));
    expect(costLogAppends).toHaveLength(2);
    expect(realFs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
  });
});
