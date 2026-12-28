/** PAN-7438: the line each start leaves. */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubLooks, GitHubStartReport } from '@overdeck/contracts';

import { START_WINDOW_MS } from '../budget.js';
import { answerDeaconBudget, finishServerStart, serverGitHubBudget, serverHourReport, serverStartReport, startServerGitHubBudget } from '../budget-link.js';
import { appendLedgerEntry, type LedgerEntryInput } from '../ledger.js';
import { GAPS_END_MS, hourRecordsPath, readLastHour, readLastStart, START_RECORDS_KEPT, startRecordsPath, writeHourRecord, writeStartRecord } from '../start-record.js';

const START = Date.parse('2026-12-26T16:10:00Z');
const MINUTE = 60_000;
const report = (startedAt: number): GitHubStartReport => ({
  startedAt, endedAt: startedAt + START_WINDOW_MS, limit: 20, enforced: false, automatic: 1, work: 0, writes: 0, deliberate: 0,
  connections: 1, refused: 0, outsideDoor: 0, otherCommands: 0, estimated: false, callers: [],
});
const lines = async () => (await readFile(startRecordsPath(), 'utf-8')).trimEnd().split('\n').map((line) => JSON.parse(line) as GitHubStartReport);

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'start-record-'));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('starts.jsonl', () => {
  it('keeps the newest 50 lines', async () => {
    expect(readLastStart()).toBeNull();
    for (let i = 1; i <= START_RECORDS_KEPT + 2; i += 1) await writeStartRecord(report(i));
    const kept = await lines();
    expect([kept.length, kept[0]!.startedAt, kept.at(-1)!.startedAt]).toEqual([50, 3, 52]);
    expect(readLastStart()).toEqual(report(52));
  });

  it('keeps the hours of 3 days (PAN-7648)', async () => {
    const hour = (startedAt: number): GitHubLooks => ({ startedAt, endedAt: startedAt + 1, wanted: 0, made: 0, refused: 0, longestGapMs: 0, longestGapCaller: null, callers: [] });
    for (let i = 1; i <= 74; i += 1) await writeHourRecord(hour(i));
    expect((await readFile(hourRecordsPath(), 'utf-8')).trimEnd().split('\n')).toHaveLength(72);
    expect(readLastHour()).toEqual(hour(74));
  });

  it('skips a broken line and one of another shape', async () => {
    await writeStartRecord(report(1));
    await appendFile(startRecordsPath(), '{"startedAt": 2}\n{"startedAt": 3, "auto');
    expect(readLastStart()).toEqual(report(1));
  });
});

describe('the start of the server', () => {
  let stop: () => void;
  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stop = startServerGitHubBudget({ isPeerDashboard: false, startedAt: START });
  });
  afterEach(() => { stop(); });

  const send = (id: string, kind: 'work' | 'write' | 'deliberate' | 'background', from: 'server' | 'deacon' = 'server') => {
    const call = { id, caller: 'close-out' as const, class: kind, from };
    const sent = { requests: 2, connections: 1, estimated: false };
    if (from === 'server') {
      serverGitHubBudget()!.enter(call);
      serverGitHubBudget()!.settle(call, sent);
    } else {
      answerDeaconBudget(serverGitHubBudget(), { type: 'github-budget', ask: null, call }, () => undefined);
      answerDeaconBudget(serverGitHubBudget(), { type: 'github-budget-sent', call, sent }, () => undefined);
    }
  };

  it('writes one line when its 5 minutes and the gaps in them are over, with the gh commands of other processes', async () => {
    const line = (overrides: Partial<LedgerEntryInput>): LedgerEntryInput => ({
      ts: new Date(START + 60_000).toISOString(), kind: 'call', caller: 'agent', pool: 'user', bucket: 'rest', cost: 1, estimated: false, outcome: 'ok', op: 'pr view', ...overrides,
    });
    send('1-1', 'work');
    send('1-2', 'write');
    send('1-3', 'deliberate');
    send('4242-1', 'background', 'deacon');
    await appendLedgerEntry(line({ pid: 7 }));
    await appendLedgerEntry(line({ pid: 8 }));
    await appendLedgerEntry(line({ pid: 7, op: 'auth token' }));
    await appendLedgerEntry(line({ pid: 7, kind: 'sample' }));
    await appendLedgerEntry(line({ pid: 7, ts: new Date(START - 1_000).toISOString() }));
    await appendLedgerEntry(line({ pid: 4242 }));
    await appendLedgerEntry(line({ pid: process.pid }));

    vi.advanceTimersByTime(START_WINDOW_MS - 1);
    expect(serverStartReport()).toMatchObject({ endedAt: null, otherCommands: null, automatic: 2, work: 2, writes: 2 });
    vi.advanceTimersByTime(1 + GAPS_END_MS);
    await finishServerStart();
    send('1-4', 'write');
    await finishServerStart();

    const written = await lines();
    expect(written).toEqual([{
      startedAt: START, endedAt: START + START_WINDOW_MS, limit: 20, enforced: true, automatic: 2, work: 2, writes: 2, deliberate: 2,
      connections: 4, refused: 0, outsideDoor: 0, otherCommands: 2, estimated: false,
      callers: [
        { caller: 'close-out', from: 'deacon', automatic: 2, work: 0, writes: 0, deliberate: 0, connections: 1, refused: 0 },
        { caller: 'close-out', from: 'server', automatic: 0, work: 2, writes: 2, deliberate: 2, connections: 3, refused: 0 },
      ],
      looks: {
        startedAt: START, endedAt: START + START_WINDOW_MS, wanted: 2, made: 2, refused: 0, longestGapMs: 0, longestGapCaller: null,
        callers: [{ caller: 'close-out', from: 'deacon', wanted: 2, refused: 0, longestGapMs: 0 }],
      },
    }]);
    expect(serverStartReport()).toEqual(written[0]);
  });

  it('writes its line when the server stops earlier, and not again at minute 5', async () => {
    send('1-1', 'write');
    vi.advanceTimersByTime(90_000);
    await finishServerStart();
    vi.advanceTimersByTime(START_WINDOW_MS);
    await finishServerStart();
    expect(await lines()).toEqual([expect.objectContaining({ startedAt: START, endedAt: START + 90_000, automatic: 0, writes: 2 })]);
  });

  it('leaves a line for each hour, and the last one covers what was left (PAN-7648)', async () => {
    const hours = async () => (await readFile(hourRecordsPath(), 'utf-8')).trimEnd().split('\n').map((line) => JSON.parse(line) as GitHubLooks);
    expect(serverHourReport()).toBeNull();
    vi.advanceTimersByTime(START_WINDOW_MS);
    send('1-1', 'background');
    expect(serverHourReport()).toMatchObject({ endedAt: null, wanted: 2 });
    vi.advanceTimersByTime(65 * MINUTE);
    send('1-2', 'background');
    // The last full hour, not the running one.
    expect(serverHourReport()).toMatchObject({ startedAt: START + START_WINDOW_MS, endedAt: START + 65 * MINUTE, wanted: 2 });
    vi.advanceTimersByTime(60 * MINUTE);
    await finishServerStart();
    expect((await hours()).map(({ startedAt, endedAt, wanted }) => [(startedAt - START) / MINUTE, (endedAt! - START) / MINUTE, wanted])).toEqual([[5, 65, 2], [65, 125, 2], [125, 130, 0]]);
    expect(await lines()).toHaveLength(1);

    await appendFile(hourRecordsPath(), '{"startedAt": 2}\nbroken');
    expect(readLastHour()).toMatchObject({ startedAt: START + 125 * MINUTE });
  });

  it('the line of the start knows the whole gap of a look that was refused in its last seconds (PAN-7648)', async () => {
    vi.advanceTimersByTime(START_WINDOW_MS - 10_000);
    // Two places each: the last one finds none, and its caller asks again when it was told.
    for (let i = 1; i <= 11; i += 1) send(`1-${i}`, 'background');
    vi.advanceTimersByTime(30_000);
    send('1-12', 'background');
    vi.advanceTimersByTime(GAPS_END_MS - 20_000);
    await finishServerStart();
    const [line] = await lines();
    expect(line!.looks).toMatchObject({ endedAt: START + START_WINDOW_MS, longestGapCaller: 'close-out' });
    expect(line!.looks!.longestGapMs).toBeGreaterThan(10_000);
    // The refused one was not made. When its caller asked again, it was a look of the hour after the start.
    expect(line!.looks).toMatchObject({ wanted: 21, made: 20, refused: 1 });
  });

  it('does not fail the shutdown when the line cannot be written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('OVERDECK_HOME', '/dev/null/nowhere');
    await finishServerStart();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be written'), expect.anything());
  });
});
