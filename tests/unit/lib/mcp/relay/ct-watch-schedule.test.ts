/**
 * PAN-5496 W-4: the Certificate Transparency schedule. Fake timers drive the ticks; real
 * files in a temporary directory hold issued.json and ct-watch.json. After each fake-time
 * step the test awaits `settled()`, so the tick's real file reads finish before time moves
 * on. Injected lookups, so nothing reaches crt.sh.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivityEmitOutcome } from '../../../../../src/lib/activity-logger.js';
import { recordIssuedCertificate } from '../../../../../src/lib/mcp/relay/cert-store.js';
import type { CtLookup } from '../../../../../src/lib/mcp/relay/ct-log.js';
import { writeCtWatchState } from '../../../../../src/lib/mcp/relay/ct-state.js';
import {
  CT_CHECK_INTERVAL_MS,
  CT_TICK_MS,
  RelayCtWatch,
} from '../../../../../src/lib/mcp/relay/ct-watch.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const T = Date.parse('2026-12-06T10:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

let root: string;
let dir: string;
let lookupOk: boolean;
let lookup: ReturnType<typeof vi.fn<(name: string) => Promise<CtLookup>>>;
let watch: RelayCtWatch;

/**
 * Advance fake time one minute at a time, letting each tick's real I/O finish. Ticks fall
 * on whole minutes, so each fires at the end of a step and re-arms without drift.
 */
async function advance(ms: number): Promise<void> {
  let left = ms;
  while (left > 0) {
    const step = Math.min(left, MIN);
    await vi.advanceTimersByTimeAsync(step);
    await watch.settled();
    left -= step;
  }
}

async function recordOwn(obtainedAt: number): Promise<void> {
  await recordIssuedCertificate(dir, {
    hostname: HOST,
    serial: '1eee6',
    notBefore: new Date(obtainedAt).toISOString(),
    notAfter: new Date(obtainedAt + 90 * 24 * HOUR).toISOString(),
    ca: 'acme-v02.api.letsencrypt.org',
    obtainedAt: new Date(obtainedAt).toISOString(),
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ct-schedule-'));
  dir = join(root, 'mcp-relay');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T);
  lookupOk = true;
  lookup = vi.fn(async () => (lookupOk ? { ok: true, entries: [] } : { ok: false, reason: 'http_status', detail: 'status 502' }));
  watch = new RelayCtWatch({
    hostname: HOST,
    dir,
    lookup,
    emit: vi.fn(async (): Promise<ActivityEmitOutcome> => 'appended'),
    log: () => {},
  });
});

afterEach(async () => {
  watch.stop();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

describe('RelayCtWatch', () => {
  it('runs 10-20 minutes after the certificate was obtained, then every 24 hours', async () => {
    await recordOwn(T);
    watch.start();
    await advance(9 * MIN);
    expect(lookup).not.toHaveBeenCalled();
    await advance(11 * MIN);
    expect(lookup).toHaveBeenCalledTimes(2);
    const firstRunAt = T + CT_TICK_MS; // the first tick after start() is the first run
    await advance(firstRunAt + CT_CHECK_INTERVAL_MS - Date.now() - MIN);
    expect(lookup).toHaveBeenCalledTimes(2);
    await advance(CT_TICK_MS + MIN);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('retries a failed run after one hour, not before', async () => {
    await recordOwn(T);
    lookupOk = false;
    watch.start();
    await advance(CT_TICK_MS);
    expect(lookup).toHaveBeenCalledTimes(1);
    lookupOk = true;
    await advance(59 * MIN);
    expect(lookup).toHaveBeenCalledTimes(1);
    await advance(11 * MIN);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('does nothing without an issued.json entry for the hostname', async () => {
    watch.start();
    await advance(2 * HOUR);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does nothing after stop()', async () => {
    await recordOwn(T - HOUR);
    watch.start();
    watch.stop();
    await advance(48 * HOUR);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('arms one chain when start() is called twice', async () => {
    await recordOwn(T - HOUR);
    watch.start();
    watch.start();
    await advance(CT_TICK_MS);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('takes the due time from ct-watch.json across a restart', async () => {
    await recordOwn(T - 48 * HOUR);
    await writeCtWatchState(dir, { hostname: HOST, checkedAt: new Date(T - 23 * HOUR).toISOString(), unknown: [] });
    watch.start();
    await advance(HOUR - MIN);
    expect(lookup).not.toHaveBeenCalled();
    await advance(11 * MIN);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
