/** PAN-7685 WI-1: each person's last look at a project, against a real overdeck.db. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { listProjectSeen, noteProjectSeen, visitSince, VISIT_GAP_MS } from '../../../../src/lib/overdeck/project-seen.js';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7685-store-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const row = () => listProjectSeen('operator')[0];

describe('project-seen', () => {
  it('has nothing to count from before the first look and during the first visit', () => {
    expect(listProjectSeen('operator')).toEqual([]);
    expect(visitSince(undefined, NOW)).toBeNull();
    noteProjectSeen('operator', 'demo', NOW - 1_000, NOW);
    noteProjectSeen('operator', 'demo', NOW + 9 * MINUTE, NOW + 10 * MINUTE);
    expect(listProjectSeen('operator')).toEqual([{ key: 'demo', lookedAtMs: NOW + 10 * MINUTE, seenToMs: NOW + 9 * MINUTE, before: null }]);
    expect(visitSince(row(), NOW + 11 * MINUTE)).toBeNull();
  });

  it('keeps the look before the visit for the whole next visit, also from a new handle on the file', () => {
    noteProjectSeen('operator', 'demo', NOW - 5 * MINUTE, NOW);
    const first = { lookedAtMs: NOW, seenToMs: NOW - 5 * MINUTE };
    const next = NOW + 31 * MINUTE;
    expect(visitSince(row(), next)).toEqual(first);
    noteProjectSeen('operator', 'demo', next - 1_000, next);
    noteProjectSeen('operator', 'demo', next + 28 * MINUTE, next + 29 * MINUTE);
    closeOverdeckDatabase();
    expect(row()).toEqual({ key: 'demo', lookedAtMs: next + 29 * MINUTE, seenToMs: next + 28 * MINUTE, before: first });
    expect(visitSince(row(), next + 58 * MINUTE)).toEqual(first);
    // Half an hour after the last look the visit is over, and the page counts from that look.
    expect(visitSince(row(), next + 59 * MINUTE)).toEqual({ lookedAtMs: next + 29 * MINUTE, seenToMs: next + 28 * MINUTE });
  });

  it('ends a visit at exactly 30 minutes, for the read and for the next look alike', () => {
    noteProjectSeen('operator', 'demo', NOW, NOW);
    expect(visitSince(row(), NOW + VISIT_GAP_MS - 1)).toBeNull();
    expect(visitSince(row(), NOW + VISIT_GAP_MS)).toEqual({ lookedAtMs: NOW, seenToMs: NOW });
    noteProjectSeen('operator', 'demo', NOW, NOW + VISIT_GAP_MS);
    expect(row()?.before).toEqual({ lookedAtMs: NOW, seenToMs: NOW });

    noteProjectSeen('operator', 'other', NOW, NOW);
    noteProjectSeen('operator', 'other', NOW, NOW + VISIT_GAP_MS - 1);
    expect(listProjectSeen('operator')[1]?.before).toBeNull();
  });

  it('never moves the seen time back and never stores one after the server time', () => {
    noteProjectSeen('operator', 'demo', NOW + 60 * MINUTE, NOW);
    expect(row()?.seenToMs).toBe(NOW);
    noteProjectSeen('operator', 'demo', NOW - 60 * MINUTE, NOW + MINUTE);
    expect(row()).toMatchObject({ lookedAtMs: NOW + MINUTE, seenToMs: NOW });
    noteProjectSeen('operator', 'demo', NOW + 60 * MINUTE, NOW + 2 * MINUTE);
    expect(row()?.seenToMs).toBe(NOW + 2 * MINUTE);
  });

  it('keeps two persons apart', () => {
    noteProjectSeen('operator', 'demo', NOW, NOW);
    noteProjectSeen('member:u1', 'demo', NOW + 40 * MINUTE, NOW + 40 * MINUTE);
    noteProjectSeen('member:u1', 'second', NOW + 41 * MINUTE, NOW + 41 * MINUTE);
    expect(listProjectSeen('operator')).toEqual([{ key: 'demo', lookedAtMs: NOW, seenToMs: NOW, before: null }]);
    expect(listProjectSeen('member:u1').map(({ key, lookedAtMs, before }) => [key, lookedAtMs, before])).toEqual([
      ['demo', NOW + 40 * MINUTE, null],
      ['second', NOW + 41 * MINUTE, null],
    ]);
    expect(listProjectSeen('member:u2')).toEqual([]);
  });
});
