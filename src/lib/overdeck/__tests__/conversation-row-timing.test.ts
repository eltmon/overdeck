/** PAN-5804: transcript last write, repair ended_at and agent launch time. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentLaunchMs, lastTranscriptWriteMs, repairEndedAtMs } from '../conversation-row-timing.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5804-row-timing-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function transcript(name: string, mtimeSec: number): string {
  const path = join(home, 'transcripts', name);
  mkdirSync(join(home, 'transcripts'), { recursive: true });
  writeFileSync(path, '{}\n');
  utimesSync(path, mtimeSec, mtimeSec);
  return path;
}

function writeIndex(session: string, lines: string[]): void {
  mkdirSync(join(home, 'agents', session), { recursive: true });
  writeFileSync(join(home, 'agents', session, 'sessions.json'), `${lines.join('\n')}\n`);
}

const entry = (sessionId: string, path?: string) =>
  JSON.stringify({ sessionId, at: '2026-11-01T00:00:00.000Z', source: 'spawn', ...(path ? { path } : {}) });

describe('lastTranscriptWriteMs', () => {
  it('returns the newest mtime among indexed transcript paths', async () => {
    const older = transcript('a.jsonl', 1_700_000_000);
    const newer = transcript('b.jsonl', 1_700_000_500);
    writeIndex('conv-x', [entry('a', newer), entry('b', older)]);

    expect(await lastTranscriptWriteMs('conv-x', { overdeckHome: home })).toBe(1_700_000_500_000);
  });

  it('returns null when the index is missing or names no existing file', async () => {
    expect(await lastTranscriptWriteMs('conv-missing', { overdeckHome: home })).toBeNull();

    writeIndex('conv-y', [entry('a', join(home, 'transcripts', 'gone.jsonl')), entry('b')]);
    expect(await lastTranscriptWriteMs('conv-y', { overdeckHome: home })).toBeNull();
  });

  it('reads only the tail of a large index', async () => {
    const old = transcript('old.jsonl', 1_600_000_000);
    const newest = transcript('newest.jsonl', 1_700_000_900);
    const filler = Array.from({ length: 2_000 }, (_, i) => entry(`filler-${i}`, old));
    writeIndex('agent-big', [...filler, entry('newest', newest)]);

    expect(await lastTranscriptWriteMs('agent-big', { overdeckHome: home })).toBe(1_700_000_900_000);
  });
});

describe('repairEndedAtMs', () => {
  it('repairEndedAtMs clamps to created_at and now, and falls back to last_attached_at without a write', () => {
    const row = { createdAtMs: 1_000, lastAttachedAtMs: 5_000 };
    expect(repairEndedAtMs(row, null, 9_000)).toBe(5_000);
    expect(repairEndedAtMs({ createdAtMs: 1_000, lastAttachedAtMs: null }, null, 9_000)).toBe(1_000);
    expect(repairEndedAtMs(row, 500, 9_000)).toBe(1_000);
    expect(repairEndedAtMs(row, 20_000, 9_000)).toBe(9_000);
    expect(repairEndedAtMs(row, 3_000, 9_000)).toBe(3_000);
    expect(repairEndedAtMs({ createdAtMs: 1_000, lastAttachedAtMs: 50_000 }, null, 9_000)).toBe(9_000);
  });
});

describe('agentLaunchMs', () => {
  it('agentLaunchMs returns the later of startedAt and lastResumeAt, and null for a missing state.json', async () => {
    mkdirSync(join(home, 'agents', 'agent-pan-1'), { recursive: true });
    writeFileSync(join(home, 'agents', 'agent-pan-1', 'state.json'), JSON.stringify({
      startedAt: '2026-10-01T00:00:00.000Z',
      lastResumeAt: '2026-11-30T12:00:00.000Z',
    }));

    expect(await agentLaunchMs('agent-pan-1', { overdeckHome: home })).toBe(Date.parse('2026-11-30T12:00:00.000Z'));
    expect(await agentLaunchMs('agent-missing', { overdeckHome: home })).toBeNull();
  });
});
