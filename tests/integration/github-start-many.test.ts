/**
 * PAN-7683: a start with many known projects, of which most are quiet. The reader asks about them one group of 30 after the
 * other, and nobody else asks about one before its turn. This is the net for a reader of GitHub that was missed: it takes
 * "not known" for a reason to ask. Without the list of deferred ones the ticket poller alone asked for 113 too many here.
 *
 * With 60 projects the last turn comes at minute 5. With 100 it comes after 15, when several readers stop waiting.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeWorld, MINUTE, openWorld, REPOSITORIES, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const PROJECTS = 100;
let world: StartWorld;
let startedAt: number;
let quiet: MeasuredLife;

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-many-')), PROJECTS);
  await runLife(world, undefined, { places: 1_000, minutes: 10 });
  startedAt = Date.now(); // wall-clock-ok: the faked clock
  quiet = await runLife(world, undefined, { minutes: 20 });
}, 300_000);
afterAll(() => closeWorld(world));

describe('the second start with 100 projects', () => {
  const minuteOf = (at: number) => (at - startedAt) / MINUTE;
  /** When the reader first asked about each. */
  const turns = () => {
    const first = new Map<string, number>();
    for (const { call, at, repositories } of quiet.received) {
      if (call?.caller === 'github-state') for (const name of repositories) first.set(name, Math.min(first.get(name) ?? Infinity, at));
    }
    return first;
  };

  it('asks about them one group after the other', () => {
    const first = turns();
    const at = REPOSITORIES.slice(0, PROJECTS).map((name) => minuteOf(first.get(name) ?? Infinity));
    expect(at.filter((minute) => minute < 1).length).toBeGreaterThan(0);
    // Some still wait when the 15 minutes of the others are over, or this would prove nothing.
    expect(at.filter((minute) => minute > 15).length).toBeGreaterThan(0);
  });

  it('no other caller asks about a repository before its turn', () => {
    const first = turns();
    const early = quiet.received.filter(({ call }) => call?.caller !== 'github-state').flatMap(({ call, what, at, by, repositories }) =>
      repositories.filter((name) => at < (first.get(name) ?? Infinity)).map((name) => `${minuteOf(at).toFixed(1)} min, ${call?.caller ?? 'no door'}: ${name} in ${what} by ${by}`));
    expect(early, early.join('\n')).toEqual([]);
  });

  it('stays within the looks of a start', () => {
    expect(quiet.report.automatic).toBeLessThanOrEqual(20);
    expect(quiet.report.refused).toBe(0);
    expect(world.unknown).toEqual([]);
  });
});
