import { appendFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectPiCostEvents } from '../../../../src/lib/costs/reconciler.js';
import { recordFileReconcileState } from '../../../../src/lib/costs/skip-cache.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';

let root: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-3743-pi-collect-'));
  previousHome = process.env.HOME;
  process.env.HOME = root;
  process.env.OVERDECK_HOME = join(root, '.overdeck');
  getOverdeckDatabase();
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  delete process.env.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

describe('collectPiCostEvents', () => {
  it('returns parsed events and verdicts without recording them', async () => {
    const agentDir = join(root, '.overdeck', 'agents', 'agent-pan-3743');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-3743', role: 'work' }));
    writeFileSync(join(agentDir, 'session.jsonl'), [
      '{"type":"session","version":3}',
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-08-16T10:00:00Z',
        message: { role: 'assistant', provider: 'zai', model: 'glm-5.2', responseId: 'r1',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } } }),
    ].join('\n') + '\n'); // pi ends every entry with a newline; a final partial line is left unread (PAN-6442)

    const result = await collectPiCostEvents();

    expect(result.stats).toEqual({ scanned: 1, cacheSkipped: 0, sessionsWithData: 1 });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.event).toMatchObject({ issueId: 'PAN-3743', agentId: 'agent-pan-3743' });
    expect(result.verdicts).toHaveLength(1);
    expect(result.verdicts[0]?.verdict).toBe('imported');
  });

  it('returns large transcripts in bounded event batches', async () => {
    const agentDir = join(root, '.overdeck', 'agents', 'agent-pan-3743');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-3743', role: 'work' }));
    writeFileSync(join(agentDir, 'session.jsonl'), [
      '{"type":"session","version":3}',
      ...['m1', 'm2'].map((id, index) => JSON.stringify({
        type: 'message', id, timestamp: `2026-08-16T10:00:0${index}Z`,
        message: { role: 'assistant', provider: 'zai', model: 'glm-5.2', responseId: `r${index}`,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } },
      })),
    ].join('\n') + '\n'); // pi ends every entry with a newline; a final partial line is left unread (PAN-6442)

    const batches: Array<{ events: unknown[]; verdicts: unknown[] }> = [];
    const result = await collectPiCostEvents({
      maxEvents: 1,
      onBatch: async batch => { batches.push(batch); },
    });

    expect(batches.map(batch => batch.events.length)).toEqual([1, 1, 0]);
    expect(batches.at(-1)?.verdicts).toHaveLength(1);
    expect(result.events).toHaveLength(0);
  });

  it('batches several changed transcripts into one onBatch call below both thresholds', async () => {
    for (const agentId of ['agent-pan-1', 'agent-pan-2', 'agent-pan-3']) {
      const agentDir = join(root, '.overdeck', 'agents', agentId);
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: agentId.toUpperCase(), role: 'work' }));
      writeFileSync(join(agentDir, 'session.jsonl'), ['{"type":"session","version":3}', JSON.stringify({
        type: 'message', id: 'm1', timestamp: '2026-08-16T10:00:00Z',
        message: { role: 'assistant', provider: 'zai', model: 'glm-5.2', responseId: `r-${agentId}`,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } },
      })].join('\n') + '\n');
    }

    const batches: Array<{ events: unknown[]; verdicts: unknown[] }> = [];
    await collectPiCostEvents({
      maxEvents: 10,
      maxVerdicts: 10,
      onBatch: async batch => { batches.push(batch); },
    });

    expect(batches).toHaveLength(1);
    expect(batches[0]?.events).toHaveLength(3);
    expect(batches[0]?.verdicts).toHaveLength(3);
  });

  function usageLine(id: string, ts: string): string {
    return JSON.stringify({
      type: 'message', id, timestamp: ts,
      message: { role: 'assistant', provider: 'zai', model: 'glm-5.2', responseId: `r-${id}`,
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } },
    });
  }

  it('never opens or records appserver-events.jsonl or acp-session.jsonl', async () => {
    const agentDir = join(root, '.overdeck', 'agents', 'agent-pan-3743');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-3743', role: 'work' }));
    writeFileSync(join(agentDir, 'session.jsonl'), ['{"type":"session","version":3}', usageLine('m1', '2026-08-16T10:00:00Z')].join('\n') + '\n');
    // Neither file is a pi transcript header; if opened and sniffed, the collector would still skip them,
    // but NON_TRANSCRIPT_JSONL must skip them by name alone, without ever opening them.
    writeFileSync(join(agentDir, 'appserver-events.jsonl'), '{"type":"session","version":3}\nnot-a-real-event\n');
    writeFileSync(join(agentDir, 'acp-session.jsonl'), '{"type":"session","version":3}\nnot-a-real-event\n');

    const result = await collectPiCostEvents();

    expect(result.stats.scanned).toBe(1);
    expect(result.verdicts).toHaveLength(1);
    expect(result.verdicts[0]?.path).toBe(join(agentDir, 'session.jsonl'));
  });

  it('limits the walk to agentIds', async () => {
    for (const agentId of ['agent-pan-1', 'agent-pan-2']) {
      const agentDir = join(root, '.overdeck', 'agents', agentId);
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: agentId.toUpperCase(), role: 'work' }));
      writeFileSync(join(agentDir, 'session.jsonl'), ['{"type":"session","version":3}', usageLine('m1', '2026-08-16T10:00:00Z')].join('\n') + '\n');
    }

    const result = await collectPiCostEvents({ agentIds: ['agent-pan-1'] });

    expect(result.stats.scanned).toBe(1);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.event).toMatchObject({ agentId: 'agent-pan-1' });
  });

  it('does not read state.json for an agent whose transcripts are unchanged', async () => {
    const agentDir = join(root, '.overdeck', 'agents', 'agent-pan-9999');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-1', role: 'work' }));
    writeFileSync(join(agentDir, 'session.jsonl'), ['{"type":"session","version":3}', usageLine('m1', '2026-08-16T10:00:00Z')].join('\n') + '\n');

    const first = await collectPiCostEvents();
    expect(first.events).toHaveLength(1);
    for (const verdict of first.verdicts) recordFileReconcileState(verdict);

    // state.json now disagrees with what was recorded; an unchanged transcript must never read it.
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-9999', role: 'work' }));

    const second = await collectPiCostEvents();
    expect(second.events).toHaveLength(0);
    expect(second.stats.cacheSkipped).toBe(1);

    appendFileSync(join(agentDir, 'session.jsonl'), usageLine('m2', '2026-08-16T10:00:01Z') + '\n');

    const third = await collectPiCostEvents();
    expect(third.events).toHaveLength(1);
    expect(third.events[0]?.event).toMatchObject({ issueId: 'PAN-9999' });
  });

  it('follows a symlinked agent directory', async () => {
    const realDir = join(root, 'real-agent-dir');
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, 'state.json'), JSON.stringify({ issueId: 'PAN-5', role: 'work' }));
    writeFileSync(join(realDir, 'session.jsonl'), ['{"type":"session","version":3}', usageLine('m1', '2026-08-16T10:00:00Z')].join('\n') + '\n');
    const agentsDir = join(root, '.overdeck', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    symlinkSync(realDir, join(agentsDir, 'agent-pan-5'), 'dir');

    const result = await collectPiCostEvents();

    expect(result.stats.scanned).toBe(1);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.event).toMatchObject({ issueId: 'PAN-5', agentId: 'agent-pan-5' });
  });
});
