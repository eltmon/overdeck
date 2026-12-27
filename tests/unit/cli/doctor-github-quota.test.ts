/** PAN-4264 Work Item 18: `pan doctor github-quota --json` reports per-caller totals from the ledger. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const refreshLimits = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../src/lib/github-quota/sampler.js', () => ({ refreshStaleRateLimits: refreshLimits }));

import { checkGitHubEvents, checkGitHubStart, doctorGithubQuotaCommand } from '../../../src/cli/commands/doctor-github-quota.js';
import { eventRecordsPath, recordGitHubEvent } from '../../../src/lib/github-quota/event-record.js';
import { appendLedgerEntry, type LedgerEntryInput } from '../../../src/lib/github-quota/ledger.js';
import { recordGitHubRefusal } from '../../../src/lib/github-quota/pause-gate.js';
import { writeHourRecord, writeStartRecord } from '../../../src/lib/github-quota/start-record.js';

function call(overrides: Partial<LedgerEntryInput>): LedgerEntryInput {
  return { kind: 'call', caller: 'pipeline-membership', pool: 'user', bucket: 'graphql', cost: 1, estimated: false, outcome: 'ok', ...overrides };
}

describe('pan doctor github-quota (PAN-4264)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-doctor-quota-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('prints per-caller totals, samples and the active pause as JSON', async () => {
    await appendLedgerEntry(call({ cost: 40 }));
    await appendLedgerEntry(call({ cost: 2 }));
    await appendLedgerEntry(call({ caller: 'ci-repair', bucket: 'rest', estimated: true }));
    await appendLedgerEntry(call({ kind: 'sample', caller: 'quota-sampler', cost: 0, remaining: 4900, limit: 5000 }));
    await recordGitHubRefusal({ pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'secondary' } });

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand({ json: true });
    const report = JSON.parse(String(log.mock.calls[0]![0]));

    expect(report.callers).toEqual([
      { caller: 'pipeline-membership', graphql: { points: 42, calls: 2 }, rest: { points: 0, calls: 0 }, estimated: false },
      { caller: 'ci-repair', graphql: { points: 0, calls: 0 }, rest: { points: 1, calls: 1 }, estimated: true },
      { caller: 'pr-sync', graphql: { points: 1, calls: 1 }, rest: { points: 0, calls: 0 }, estimated: true },
    ]);
    expect(report.samples).toEqual([expect.objectContaining({ pool: 'user', bucket: 'graphql', remaining: 4900, limit: 5000 })]);
    expect(report.pause).toEqual([expect.objectContaining({ pool: 'user', bucket: 'graphql', kind: 'secondary' })]);
    expect(report.skippedProjects).toEqual([]);
    expect(report.appMissingRepos).toEqual([]);
    // Operator grouping is off by default: the remote view says why it is unavailable.
    expect(report.otherInstalls).toMatchObject({ available: false, installs: [] });
    expect(report.otherInstalls.reason).toContain('operator_grouping');
  });

  it('counts requests without an answer per caller, apart from the calls (PAN-7396)', async () => {
    await appendLedgerEntry(call({ caller: 'pr-cache', cost: 3 }));
    for (let i = 0; i < 4; i += 1) await appendLedgerEntry(call({ caller: 'pr-cache', cost: 0, outcome: 'unreachable', family: 'graphql', op: 'pr list' }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand({ json: true });
    const report = JSON.parse(String(log.mock.calls[0]![0]));
    expect(report.callers).toEqual([{ caller: 'pr-cache', graphql: { points: 3, calls: 1 }, rest: { points: 0, calls: 0 }, estimated: false, unreachable: 4 }]);
    expect(report.topOps).toEqual([]);
    log.mockClear();
    await doctorGithubQuotaCommand();
    const text = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(text).toMatch(/no answer/);
    expect(text).toMatch(/pr-cache\s+3\s+0\s+1\s+4\s+no/);
    expect(refreshLimits).toHaveBeenCalled();
  });

  it('shows the looks of the last start and the last hour, and by caller who had to wait (PAN-7648)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const startedAt = Date.parse('2026-12-27T19:00:00Z');
    const quiet = { startedAt, endedAt: startedAt + 300_000, wanted: 16, made: 16, refused: 0, longestGapMs: 0, longestGapCaller: null, callers: [] };
    const hour = {
      startedAt: startedAt + 300_000, endedAt: startedAt + 3_900_000, wanted: 214, made: 213, refused: 3, longestGapMs: 75_000, longestGapCaller: 'pr-facts',
      callers: [{ caller: 'pr-facts', from: 'server' as const, wanted: 60, refused: 3, longestGapMs: 75_000 }, { caller: 'pr-sync', from: 'server' as const, wanted: 9, refused: 0, longestGapMs: 0 }],
    };
    await writeStartRecord({
      startedAt, endedAt: startedAt + 300_000, limit: 20, enforced: false, automatic: 16, work: 0, writes: 0, deliberate: 0, connections: 10,
      refused: 0, outsideDoor: 0, otherCommands: 0, estimated: false, callers: [], looks: quiet,
    });
    await writeHourRecord(hour);
    await doctorGithubQuotaCommand();
    const text = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(text).toContain('looks: 16 wanted, 16 made, 0 refused, longest gap none');
    expect(text).toContain('looks: 214 wanted, 213 made, 3 refused, longest gap 75 s (pr-facts)');
    expect(text).toContain('the limit only counts');
    expect(text).toMatch(/pr-facts\s+server\s+60 wanted\s+3 refused\s+75 s/);
    expect(text).not.toMatch(/pr-sync\s+server\s+9 wanted/);
    log.mockClear();
    await doctorGithubQuotaCommand({ json: true });
    expect(JSON.parse(String(log.mock.calls[0]![0])).lastHour).toEqual(hour);
  });

  it('shows the last start: a row in pan doctor, by caller here, and lastStart in the JSON (PAN-7438)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const text = async () => {
      log.mockClear();
      await doctorGithubQuotaCommand();
      return log.mock.calls.map(([line]) => String(line)).join('\n');
    };
    expect(checkGitHubStart()).toEqual([]);
    expect(await text()).toContain('no start of the dashboard is recorded yet');

    const startedAt = Date.parse('2026-12-26T16:00:00Z');
    const start = {
      startedAt, endedAt: startedAt + 300_000, limit: 20, enforced: false, automatic: 18, work: 48, writes: 12, deliberate: 9, connections: 178,
      refused: 430, outsideDoor: 2, otherCommands: 17, estimated: false,
      callers: [{ caller: 'close-out', from: 'deacon' as const, automatic: 7, work: 20, writes: 3, deliberate: 0, connections: 60, refused: 150 }],
    };
    await writeStartRecord(start);
    expect(checkGitHubStart()).toEqual([{ name: 'GitHub requests at start', status: 'ok', message: 'in 5 minutes: 18 looks (goal: at most 20), 60 requests of work, 178 connections' }]);
    // A record from before looks and work were counted apart (PAN-7520).
    await writeStartRecord({ ...start, automatic: 452, work: undefined });
    expect(checkGitHubStart()[0]!.message).toBe('in 5 minutes: 452 automatic requests, looks and work together, 178 connections');
    await writeStartRecord(start);
    const shown = await text();
    expect(shown.indexOf('Last start')).toBeLessThan(shown.indexOf('Callers, last hour'));
    expect(shown).toMatch(/close-out\s+deacon\s+7\s+20\s+3\s+0\s+60/);
    expect(shown).toContain('it would have refused 430 looks');
    log.mockClear();
    await doctorGithubQuotaCommand({ json: true });
    expect(JSON.parse(String(log.mock.calls[0]![0])).lastStart).toEqual(start);

    await writeStartRecord({ ...start, endedAt: startedAt + 299_999 });
    expect(checkGitHubStart()[0]!.message).toContain('in 5 minutes: 18 looks');
    await writeStartRecord({ ...start, endedAt: startedAt + 40_000 });
    expect(checkGitHubStart()[0]!.message).toContain('in less than a minute: 18 looks');
  });

  it('holds the ceilings against what the work of the last 24 hours really sent (PAN-7501)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const text = async (): Promise<string> => {
      log.mockClear();
      await doctorGithubQuotaCommand();
      return log.mock.calls.map(([line]) => String(line)).join('\n');
    };
    expect(checkGitHubEvents()).toEqual([]);
    expect(await text()).toContain('no work asked GitHub');

    const now = Date.now();
    const ended = (kind: string, subject: string, requests: number, ceiling: number, endedAt = now - 60_000) => recordGitHubEvent({ kind, subject, requests, ceiling, endedAt, from: 'server' });
    await ended('close-out', 'PAN-1', 3, 7);
    await ended('review', 'PAN-2', 6, 14);
    await ended('close-out', 'PAN-9', 90, 7, now - 25 * 60 * 60_000);
    expect(checkGitHubEvents(now)).toEqual([{ name: 'GitHub requests per event', status: 'ok', message: '2 in the last 24 hours, all within their ceiling' }]);

    await ended('close-out', 'PAN-3', 21, 7);
    // A line that another process wrote only in part hides no other one.
    appendFileSync(eventRecordsPath(), '{"kind":"rev\n');
    for (const [subject, requests] of [['PAN-4', 15], ['PAN-5', 16], ['PAN-6', 28]] as const) await ended('review', subject, requests, 14);
    expect(checkGitHubEvents(now)).toEqual([{
      name: 'GitHub requests per event', status: 'warn',
      message: '4 of 6 in the last 24 hours sent more than their ceiling: close-out PAN-3 21 (ceiling 7), review PAN-6 28 (ceiling 14), review PAN-5 16 (ceiling 14)',
    }]);
    const shown = await text();
    expect(shown).toMatch(/close-out\s+2\s+24\s+21\s+7\s+1/);
    expect(shown).toMatch(/review\s+4\s+65\s+28\s+14\s+3/);
  });

  it('names the skipped project and the repo without the App in the text output', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = join(home, 'github-quota');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'skipped-projects.json'), JSON.stringify({ projects: [{ name: 'papers-please', path: '/p/papers-please' }] }));
    const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    writeFileSync(join(dir, 'repo-notes.json'), JSON.stringify({ repos: { 'eltmon/krux': { appInstalled: false, checkedAt: new Date().toISOString(), expiresAt } } }));

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand();
    const text = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(text).toContain('papers-please');
    expect(text).toContain('eltmon/krux');
  });

  /** PAN-6698 WI-5: two Actions refusals and calls in three families. */
  async function writeFamilyFixture(): Promise<void> {
    const nowMs = Date.now();
    const at = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60_000).toISOString();
    await appendLedgerEntry(call({ ts: at(25), caller: 'pr-cache', family: 'graphql', op: 'pr list', cost: 6 }));
    await appendLedgerEntry(call({ ts: at(24), caller: 'pr-cache', family: 'graphql', op: 'pr list', cost: 6 }));
    await appendLedgerEntry(call({ ts: at(23), caller: 'ci-repair', bucket: 'rest', family: 'actions', op: 'GET repos/:o/:r/actions/workflows/ci.yml/runs', status: 200 }));
    await appendLedgerEntry(call({ ts: at(22), caller: 'close-out', pool: 'app', bucket: 'rest', family: 'core', op: 'GET repos/:o/:r/issues/:n', status: 200 }));
    await appendLedgerEntry(call({ ts: at(21), caller: 'agent', bucket: 'rest', outcome: 'unknown' }));
    await appendLedgerEntry(call({
      ts: at(20), caller: 'ci-repair', bucket: 'rest', family: 'actions', op: 'run list', outcome: 'secondary_limited', status: 403,
    }));
    await appendLedgerEntry(call({
      ts: at(10), caller: 'ci-repair', pool: 'app', bucket: 'rest', family: 'actions', op: 'GET repos/:o/:r/actions/runs',
      outcome: 'secondary_limited', status: 403, resource: 'core', remaining: 4630, retryAfterSec: 60,
    }));
    // The hourly window began 30 minutes ago, before every call above.
    const resetAt = new Date(nowMs + 30 * 60_000).toISOString();
    await appendLedgerEntry(call({ ts: at(5), kind: 'sample', caller: 'quota-sampler', cost: 0, remaining: 4900, limit: 5000, resetAt }));
    await appendLedgerEntry(call({ ts: at(5), kind: 'sample', caller: 'quota-sampler', bucket: 'rest', cost: 0, remaining: 4990, limit: 5000, resetAt }));
  }

  it('reports families, top operations, the refusal log and the unattributed gap per pool as JSON (PAN-6698)', async () => {
    await writeFamilyFixture();

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand({ json: true });
    const report = JSON.parse(String(log.mock.calls[0]![0]));

    expect(report.families).toEqual([
      { caller: 'pr-cache', family: 'graphql', points: 12, calls: 2 },
      { caller: 'ci-repair', family: 'actions', points: 3, calls: 3 },
      { caller: 'agent', family: 'unknown', points: 1, calls: 1 },
      { caller: 'close-out', family: 'core', points: 1, calls: 1 },
    ]);
    expect(report.topOps.slice(0, 2)).toEqual([
      { op: 'pr list', family: 'graphql', points: 12, calls: 2 },
      { op: 'GET repos/:o/:r/actions/runs', family: 'actions', points: 1, calls: 1 },
    ]);
    expect(report.topOps).toHaveLength(5);
    expect(report.refusalLog).toEqual([
      expect.objectContaining({
        kind: 'secondary', family: 'actions', caller: 'ci-repair', pool: 'app', bucket: 'rest',
        status: 403, resource: 'core', remaining: 4630, retryAfterSec: 60,
      }),
      expect.objectContaining({ kind: 'secondary', family: 'actions', caller: 'ci-repair', pool: 'user', status: 403 }),
    ]);
    // user graphql: 100 spent, 12 metered. user rest: 10 spent, 3 metered. app rest: never sampled.
    expect(report.unattributedByPool).toEqual([
      { pool: 'user', bucket: 'graphql', points: 88 },
      { pool: 'user', bucket: 'rest', points: 7 },
      { pool: 'app', bucket: 'rest', points: null },
    ]);
    expect(report.unattributed).toBe(88);
  });

  it('prints the family, operation, refusal and unattributed sections as text (PAN-6698)', async () => {
    await writeFamilyFixture();

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand();
    const lines = log.mock.calls.map(([line]) => String(line));
    const text = lines.join('\n');

    expect(text.indexOf('Callers, last hour')).toBeLessThan(text.indexOf('Calls by family'));
    expect(text.indexOf('Calls by family')).toBeLessThan(text.indexOf('Top operations'));
    expect(text.indexOf('Top operations')).toBeLessThan(text.indexOf('Refusals, last hour'));
    expect(text.indexOf('Refusals, last hour')).toBeLessThan(text.indexOf('Unattributed by pool'));
    expect(text.indexOf('Unattributed by pool')).toBeLessThan(text.indexOf('Latest samples'));

    expect(lines.some((line) => /ci-repair\s+0\s+0\s+3\s+0/.test(line))).toBe(true);
    expect(lines.some((line) => /2 calls\s+12 pts\s+graphql\s+pr list/.test(line))).toBe(true);
    const refusals = lines.filter((line) => line.includes('secondary') && line.includes('actions') && line.includes('ci-repair'));
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toContain('HTTP 403 · resource core · 4630 remaining · retry after 60 s');
    expect(lines.some((line) => /user graphql\s+88 points/.test(line))).toBe(true);
    expect(lines.some((line) => /user rest\s+7 points/.test(line))).toBe(true);
    expect(lines.some((line) => /app rest\s+.*no sample/.test(line))).toBe(true);
  });

  it('prints the human sections without a ledger', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await doctorGithubQuotaCommand();
    const text = log.mock.calls.map(([line]) => String(line)).join('\n');
    for (const heading of ['Callers, last hour', 'Calls by family', 'Top operations', 'Refusals, last hour', 'Unattributed by pool', 'Latest samples', 'Active pause', 'Projects skipped for tracker config', 'Repos where the GitHub App is not installed', 'Other installs for this operator']) {
      expect(text).toContain(heading);
    }
  });
});
