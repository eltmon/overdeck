/**
 * PAN-6442: the Prime Agent sweep skips a session file whose recorded state still
 * matches its stat, re-parses a changed file in full, and lists only the named
 * agents when agentIds is given. The skip cache lives in a temp overdeck.db.
 */
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parsePrimeAgentCostEvents } from '../../cost-parsers/prime-agent-parser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { listPrimeAgentSessionFiles } from '../../runtimes/storage/prime-agent.js';
import { collectPrimeAgentCostEvents } from '../prime-agent-collector.js';
import { recordFileReconcileState } from '../skip-cache.js';

vi.mock('../../cost-parsers/prime-agent-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cost-parsers/prime-agent-parser.js')>();
  return { ...actual, parsePrimeAgentCostEvents: vi.fn(actual.parsePrimeAgentCostEvents) };
});

const PRIME_FIXTURE = join(import.meta.dirname, '../../../../tests/fixtures/prime-agent/session.jsonl');

let home: string;
const originalHome = process.env.OVERDECK_HOME;

function addPrimeSession(agentId: string): string {
  const dir = join(home, 'agents', agentId, 'prime-sessions');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '01a0e000.jsonl');
  copyFileSync(PRIME_FIXTURE, file);
  return file;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6442-prime-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.mocked(parsePrimeAgentCostEvents).mockClear();
  rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
});

describe('collectPrimeAgentCostEvents skip cache (PAN-6442)', () => {
  it('skips an unchanged prime session file and reports cacheSkipped', async () => {
    const file = addPrimeSession('agent-pan-8');
    const first = await collectPrimeAgentCostEvents(home);
    expect(first.events.length).toBeGreaterThan(0);
    for (const verdict of first.verdicts) recordFileReconcileState(verdict);
    vi.mocked(parsePrimeAgentCostEvents).mockClear();

    const second = await collectPrimeAgentCostEvents(home);

    expect(second.cacheSkipped).toBe(1);
    expect(second.events).toEqual([]);
    expect(second.verdicts).toEqual([]);
    expect(vi.mocked(parsePrimeAgentCostEvents).mock.calls.filter(([target]) => target === file)).toEqual([]);
  });

  it('re-parses a changed file in full and records a verdict', async () => {
    const file = addPrimeSession('agent-pan-8');
    const first = await collectPrimeAgentCostEvents(home);
    for (const verdict of first.verdicts) recordFileReconcileState(verdict);

    appendFileSync(file, readFileSync(PRIME_FIXTURE, 'utf8').split('\n')[2] + '\n');
    const second = await collectPrimeAgentCostEvents(home);

    const size = statSync(file).size;
    expect(second.cacheSkipped).toBe(0);
    expect(second.events.map((event) => event.requestId)).toEqual(first.events.map((event) => event.requestId));
    expect(second.verdicts).toEqual([{
      path: file, mtimeMs: statSync(file).mtimeMs, size, verdict: 'imported', inode: statSync(file).ino, byteOffset: size,
    }]);
  });

  it('agentIds limits the listing', async () => {
    const wanted = addPrimeSession('agent-pan-8');
    addPrimeSession('agent-pan-9');

    await expect(listPrimeAgentSessionFiles(join(home, 'agents'), ['agent-pan-8']))
      .resolves.toEqual([{ agentId: 'agent-pan-8', file: wanted }]);

    const result = await collectPrimeAgentCostEvents(home, { agentIds: ['agent-pan-8'] });

    expect(result.scanned).toBe(1);
    expect(new Set(result.events.map((event) => event.agentId))).toEqual(new Set(['agent-pan-8']));
  });
});
