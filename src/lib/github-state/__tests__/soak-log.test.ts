import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildGitHubQuotaSnapshot } from '../../github-quota/snapshot.js';
import { appendSoakEntry, pruneSoakLog, readSoakLog, summarizeSoak, type SoakDivergence, type SoakEntry, type SoakHeartbeat } from '../soak-log.js';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-20T00:00:00Z');
const iso = (hours: number) => new Date(START + hours * HOUR).toISOString();
/** Covers the hour that ends at `hours`. */
const beat = (hours: number, overrides: Partial<SoakHeartbeat> = {}): SoakHeartbeat => ({
  ts: iso(hours), kind: 'heartbeat', mode: 'shadow', coversMs: HOUR, compared: 10, late: 1, unexplained: 0, uncovered: {},
  requests: { app: 60, user: 120, graphql: 6, notModified: 100 }, repositories: { tracked: 9, seeded: 9 }, missingEvents: {}, ...overrides,
});
const beats = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => beat(from + index + 1));
const divergence = (hours: number): SoakDivergence => ({ ts: iso(hours), kind: 'divergence', subject: 'o/r#7', field: 'mergeable', listing: 'false', store: 'true' });
const summary = (entries: SoakEntry[], nowHours: number) => summarizeSoak(entries, START + nowHours * HOUR)!;

describe('summarizeSoak (PAN-6698 WI-15)', () => {
  it('is null before the first heartbeat', () => {
    expect(summarizeSoak([])).toBeNull();
  });

  it('is ready after 48 clean hours, not after 47', () => {
    expect(summary(beats(0, 47), 47)).toMatchObject({ shadowHours: 47, cleanHours: 47, ready: false });
    expect(summary(beats(0, 48), 48)).toMatchObject({ shadowHours: 48, cleanHours: 48, compared: 480, late: 48, ready: true, running: true });
  });

  it('starts the clean hours again at an unexplained divergence and after a gap of more than an hour', () => {
    expect(summary([...beats(0, 40), divergence(40), ...beats(40, 50)], 50)).toMatchObject({ cleanHours: 10, shadowHours: 50, ready: false });
    expect(summary([...beats(0, 40), ...beats(41, 50)], 50).cleanHours).toBe(50);
    expect(summary([...beats(0, 40), ...beats(42, 50)], 50).cleanHours).toBe(8);
  });

  it('is never ready when nothing was compared', () => {
    expect(summary(beats(0, 60).map((entry) => ({ ...entry, compared: 0 })), 60)).toMatchObject({ cleanHours: 60, ready: false });
  });

  it('reports the requests per hour, the newest divergences and a stopped dashboard', () => {
    const report = summary([...beats(0, 2), divergence(2.5), beat(3, { missingEvents: { 'o/r': ['push'] } })], 3.9);
    expect(report).toMatchObject({
      running: false, requestsPerHour: { app: 60, user: 120, graphql: 6, notModified: 100 }, missingEvents: { 'o/r': ['push'] }, unexplainedLastHour: 0,
    });
    expect(report.divergences).toHaveLength(1);
    expect(summary([...beats(0, 2), divergence(2.5), beat(3)], 3).unexplainedLastHour).toBe(1);
  });
});

describe('the soak file', () => {
  const previousHome = process.env.OVERDECK_HOME;
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'soak-log-'));
    process.env.OVERDECK_HOME = home;
  });
  afterEach(async () => {
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  it('keeps a week of entries, and the quota snapshot counts the last hour\'s divergences', async () => {
    expect(readSoakLog()).toEqual([]);
    for (const entry of [divergence(0), beat(1), divergence(8 * 24)]) await appendSoakEntry(entry);
    await pruneSoakLog(START + 8 * 24 * HOUR);
    expect(readSoakLog().map((entry) => entry.ts)).toEqual([iso(8 * 24)]);
    expect(buildGitHubQuotaSnapshot(START + (8 * 24 + 0.5) * HOUR, null).githubStateDivergences).toBe(1);
    expect(buildGitHubQuotaSnapshot(START + (8 * 24 + 2) * HOUR, null).githubStateDivergences).toBe(0);
  });
});
