/**
 * CostArchiveLive.loadSeen streaming regression (PAN-6090).
 *
 * node:fs's readFileSync is mocked to throw on the cost log so a
 * regression back to readFileSync fails loudly instead of silently
 * passing on a small fixture.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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

describe('CostArchiveLive.loadSeen (PAN-6090)', () => {
  let originalOverdeckHome: string | undefined;
  let home: string;

  beforeEach(() => {
    originalOverdeckHome = process.env.OVERDECK_HOME;
    home = mkdtempSync(join(tmpdir(), 'cost-archive-live-'));
    process.env.OVERDECK_HOME = home;
    mkdirSync(join(home, 'costs'), { recursive: true });
    vi.resetModules();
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

  it('appends exactly one new line whose requestId is req-3', async () => {
    const req1 = makeRequestEvent('req-1');
    const req2 = makeRequestEvent('req-2');
    const initial = `${JSON.stringify(req1)}\n${JSON.stringify(req2)}`; // unterminated trailing line
    writeFileSync(logPath(), initial);

    const req3 = makeRequestEvent('req-3');
    await appendViaArchive(req3);

    // append() never repairs an unterminated last line (out of scope for this
    // item, PAN-6090 hazard), so the bytes it writes land directly after the
    // existing unterminated req-2 line. Assert on what append appended rather
    // than re-splitting the whole file on '\n'.
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const content = realFs.readFileSync(logPath(), 'utf8');
    expect(content.startsWith(initial)).toBe(true);
    const added = content.slice(initial.length);
    expect(added.endsWith('\n')).toBe(true);
    expect(added.slice(0, -1)).not.toContain('\n'); // exactly one line added
    expect((JSON.parse(added) as { requestId: string }).requestId).toBe('req-3');
  });
});
