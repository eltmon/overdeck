/**
 * PAN-6465 WI-1: the dashboard stop-intent module — atomic write, round trip,
 * parse rejection, and the time-keyed coverage rule.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DASHBOARD_STOP_INTENT_FRESH_MS,
  dashboardStopIntentPath,
  parseDashboardStopIntent,
  stopIntentCoversRun,
  writeDashboardStopIntent,
} from '../../../src/lib/dashboard-stop-intent.js';

let dir: string;
let savedHome: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6465-stop-intent-'));
  savedHome = process.env.OVERDECK_HOME;
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('writeDashboardStopIntent / parseDashboardStopIntent round trip (ac1)', () => {
  it('writes an intent that parses back to the same fields', async () => {
    process.env.OVERDECK_HOME = join(dir, 'home-roundtrip');
    const T = Date.parse('2026-12-12T15:00:00.000Z');
    await writeDashboardStopIntent([42], T);
    const parsed = parseDashboardStopIntent(readFileSync(dashboardStopIntentPath(), 'utf8'));
    expect(parsed).toEqual({
      version: 1,
      requestedAt: new Date(T).toISOString(),
      requesterPid: process.pid,
      targetPids: [42],
    });
  });
});

describe('writeDashboardStopIntent write failure (ac2)', () => {
  it('resolves without throwing and logs one warning when the parent cannot be created', async () => {
    const blocker = join(dir, 'blocker-file');
    writeFileSync(blocker, 'not a directory');
    process.env.OVERDECK_HOME = join(blocker, 'home');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(writeDashboardStopIntent([1])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('[dashboard-stop-intent]');
  });
});

describe('parseDashboardStopIntent rejections (ac3)', () => {
  it('returns null for invalid JSON, wrong version, a non-ISO requestedAt and non-number targetPids', () => {
    expect(parseDashboardStopIntent('not json')).toBeNull();
    expect(
      parseDashboardStopIntent(
        JSON.stringify({ version: 2, requestedAt: new Date().toISOString(), requesterPid: 1, targetPids: [1] }),
      ),
    ).toBeNull();
    expect(
      parseDashboardStopIntent(JSON.stringify({ version: 1, requestedAt: 'soon', requesterPid: 1, targetPids: [1] })),
    ).toBeNull();
    expect(
      parseDashboardStopIntent(
        JSON.stringify({ version: 1, requestedAt: new Date().toISOString(), requesterPid: 1, targetPids: ['x'] }),
      ),
    ).toBeNull();
  });
});

describe('stopIntentCoversRun (ac4)', () => {
  const startedAtMs = Date.parse('2026-12-12T15:00:00.000Z');

  function intentAt(requestedMs: number) {
    return { version: 1 as const, requestedAt: new Date(requestedMs).toISOString(), requesterPid: 1, targetPids: [1] };
  }

  it('is true for an intent 2 s old, written after the run started', () => {
    const requestedMs = startedAtMs + 1_000;
    const nowMs = requestedMs + 2_000;
    expect(stopIntentCoversRun(intentAt(requestedMs), { startedAtMs, nowMs })).toBe(true);
  });

  it('is false for null', () => {
    expect(stopIntentCoversRun(null, { startedAtMs, nowMs: startedAtMs + 2_000 })).toBe(false);
  });

  it('is false for an intent older than the run start', () => {
    const requestedMs = startedAtMs - 1_000;
    const nowMs = requestedMs + 2_000;
    expect(stopIntentCoversRun(intentAt(requestedMs), { startedAtMs, nowMs })).toBe(false);
  });

  it('is false for an intent 61 s old', () => {
    const requestedMs = startedAtMs + 1_000;
    const nowMs = requestedMs + DASHBOARD_STOP_INTENT_FRESH_MS + 1_000;
    expect(stopIntentCoversRun(intentAt(requestedMs), { startedAtMs, nowMs })).toBe(false);
  });
});
