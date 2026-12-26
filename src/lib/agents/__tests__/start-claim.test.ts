/**
 * PAN-5243: the cross-process start claim. One live claim per agent id; a
 * second start is refused at once with the typed "already running" outcome; a
 * claim from a dead pid, an aged-out claim, or a torn claim file is reclaimed;
 * release never removes a claim another start owns.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AgentAlreadyRunningError,
  claimAgentStart,
  isAgentStartInFlight,
  START_CLAIM_STALE_MS,
  START_LAUNCH_HUNG_MS,
  startClaimPath,
  withAgentStartClaim,
} from '../start-claim.js';

const AGENT = 'agent-pan-5243';
let home: string;
let previousHome: string | undefined;

function writeForeignClaim(pid: number, claimedAt: string, token = 'foreign-token'): void {
  const path = startClaimPath(AGENT);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ pid, claimedAt, token })}\n`);
}

function claimToken(): string | undefined {
  return JSON.parse(readFileSync(startClaimPath(AGENT), 'utf8')).token;
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-start-claim-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('claimAgentStart (PAN-5243)', () => {
  it('refuses a second start while the first holds the claim, then allows one after release', async () => {
    const first = await claimAgentStart(AGENT);
    expect(startClaimPath(AGENT)).toBe(join(home, 'agents', AGENT, 'start.claim'));

    const second = await claimAgentStart(AGENT).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(AgentAlreadyRunningError);
    expect((second as AgentAlreadyRunningError).phase).toBe('starting');
    expect((second as Error).message).toContain('already running');
    expect((second as Error).message).toContain(`pid ${process.pid}`);
    expect(claimToken()).toBe(first.holder.token);

    await first.release();
    expect(existsSync(startClaimPath(AGENT))).toBe(false);
    const third = await claimAgentStart(AGENT);
    await third.release();
  });

  it('reclaims a claim whose pid is dead', async () => {
    writeForeignClaim(424242, new Date().toISOString());
    const claim = await claimAgentStart(AGENT, { isPidAlive: (pid) => pid !== 424242 });
    expect(claimToken()).toBe(claim.holder.token);
    await claim.assertHeld();
    await claim.release();
  });

  it('reclaims a claim older than the stale window even when its pid answers', async () => {
    const now = Date.parse('2026-11-14T05:00:00.000Z');
    writeForeignClaim(process.pid, new Date(now - START_CLAIM_STALE_MS - 1).toISOString());
    const claim = await claimAgentStart(AGENT, { now: () => now, isPidAlive: () => true });
    expect(claimToken()).toBe(claim.holder.token);
    await claim.release();
  });

  it('keeps a fresh claim held by a live pid', async () => {
    const now = Date.parse('2026-11-14T05:00:00.000Z');
    writeForeignClaim(process.pid, new Date(now - 5_000).toISOString());
    await expect(claimAgentStart(AGENT, { now: () => now, isPidAlive: () => true })).rejects.toBeInstanceOf(AgentAlreadyRunningError);
    expect(claimToken()).toBe('foreign-token');
  });

  it('reclaims a torn claim file only once it is old', async () => {
    const path = startClaimPath(AGENT);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    await expect(claimAgentStart(AGENT)).rejects.toBeInstanceOf(AgentAlreadyRunningError);

    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(path, old, old);
    const claim = await claimAgentStart(AGENT);
    expect(claimToken()).toBe(claim.holder.token);
    await claim.release();
  });

  it('does not remove a claim another start took over, and reports the loss', async () => {
    const claim = await claimAgentStart(AGENT);
    writeForeignClaim(process.pid, new Date().toISOString(), 'successor-token');

    await expect(claim.assertHeld()).rejects.toBeInstanceOf(AgentAlreadyRunningError);
    await claim.release();
    expect(claimToken()).toBe('successor-token');
  });
});

describe('isAgentStartInFlight (PAN-6068)', () => {
  it('is true while a live start holds the claim and false once it is released', async () => {
    const claim = await claimAgentStart(AGENT);
    await expect(isAgentStartInFlight(AGENT)).resolves.toBe(true);
    await claim.release();
    await expect(isAgentStartInFlight(AGENT)).resolves.toBe(false);
  });

  it('is false with no claim, a dead holder, or a claim past the stale window', async () => {
    await expect(isAgentStartInFlight(AGENT)).resolves.toBe(false);
    writeForeignClaim(4242, new Date().toISOString());
    await expect(isAgentStartInFlight(AGENT, { isPidAlive: () => false })).resolves.toBe(false);
    writeForeignClaim(4242, new Date(Date.now() - START_CLAIM_STALE_MS - 1).toISOString());
    await expect(isAgentStartInFlight(AGENT, { isPidAlive: () => true })).resolves.toBe(false);
  });
});

describe('withAgentStartClaim (PAN-6982)', () => {
  it('holds the claim for the whole launch and releases it when the launch settles', async () => {
    const result = await withAgentStartClaim(AGENT, async () => {
      await expect(isAgentStartInFlight(AGENT)).resolves.toBe(true);
      const second = await withAgentStartClaim(AGENT, async () => 'second').catch((error: unknown) => error);
      expect(second).toBeInstanceOf(AgentAlreadyRunningError);
      return 'launched';
    });
    expect(result).toBe('launched');
    await expect(isAgentStartInFlight(AGENT)).resolves.toBe(false);

    await expect(withAgentStartClaim(AGENT, async () => { throw new Error('launch failed'); })).rejects.toThrow('launch failed');
    expect(existsSync(startClaimPath(AGENT))).toBe(false);
  });
});

describe('isAgentStartInFlight with the launcher process identity (PAN-6068)', () => {
  const T0 = Date.parse('2026-12-05T12:00:00.000Z');

  function writeIdentifiedClaim(pid: number, claimedAtMs: number, pidStartTicks: string): void {
    const path = startClaimPath(AGENT);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ pid, claimedAt: new Date(claimedAtMs).toISOString(), token: 't', pidStartTicks })}\n`);
  }

  it('records the claiming process start time', async () => {
    const claim = await claimAgentStart(AGENT, { readPidStartTicks: () => '123456' });
    expect(JSON.parse(readFileSync(startClaimPath(AGENT), 'utf8')).pidStartTicks).toBe('123456');
    await claim.release();
  });

  it('keeps a slow launch in flight past the 30-minute claim window while its launcher still runs', async () => {
    writeIdentifiedClaim(4242, T0 - START_CLAIM_STALE_MS - 10 * 60_000, '777');
    const opts = { now: () => T0, isPidAlive: () => true, readPidStartTicks: () => '777' };

    await expect(isAgentStartInFlight(AGENT, opts)).resolves.toBe(true);
  });

  it('is not in flight once the pid belongs to another process, the launcher is gone, or it passed the hung ceiling', async () => {
    writeIdentifiedClaim(4242, T0 - 60_000, '777');
    await expect(isAgentStartInFlight(AGENT, { now: () => T0, isPidAlive: () => true, readPidStartTicks: () => '999' })).resolves.toBe(false);
    await expect(isAgentStartInFlight(AGENT, { now: () => T0, isPidAlive: () => false, readPidStartTicks: () => null })).resolves.toBe(false);

    writeIdentifiedClaim(4242, T0 - START_LAUNCH_HUNG_MS - 1, '777');
    await expect(isAgentStartInFlight(AGENT, { now: () => T0, isPidAlive: () => true, readPidStartTicks: () => '777' })).resolves.toBe(false);
  });
});
