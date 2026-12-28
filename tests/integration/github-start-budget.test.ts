/**
 * PAN-7438: what a start asks GitHub, with a ceiling for each part of Overdeck that can only go down.
 *
 * The real services of the dashboard server and the real Deacon patrol run for 5 simulated minutes, three times over
 * one home: cold, then a quiet restart, then a restart after two repositories changed. The limit acts. Only the cold one has
 * places for all, because this is about a home that learned everything; `github-start-new-user.test.ts` is about a new one.
 *
 * - Server and Deacon have their own modules, so their own caches, as in production (`github-start-modules.ts`).
 *   Shared are the counter (`wire-count.ts`), because the undici channels belong to the process, and the clock.
 * - Started: the quota services with the GitHub reader, the shared issue service, the warm-up of the
 *   projects after the first pulse, pull request sync, the UAT reconciler with its ticks, the project CI refill, delivery timelines and the
 *   merge queue tick; in the Deacon its copy of the GitHub state and the patrol. The Deacon asks GitHub over the real
 *   socket of the server (PAN-7439), and what the server sends for it counts for the Deacon.
 * - Not started, because they need a live agent, an operator or a network: the network check at boot, conversation and
 *   transcript services, the automatic merges' executor, conflict repair and the other patrols of `main.ts`, and the
 *   host hygiene of the Deacon.
 *
 * A ceiling is what this small world measures, not the number of a real computer. After a change that asks less, lower
 * it in `scripts/github-start-ceilings.txt` to the highest of 5 runs. It cannot be raised: `lint-ratchet-audit.sh`
 * refuses that. If a test fails because your change asks more, make it ask less.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeWorld, openWorld, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

type LifeName = 'cold' | 'quiet' | 'changed';

const CEILINGS_FILE = new URL('../../scripts/github-start-ceilings.txt', import.meta.url);

let world: StartWorld;
const lives = {} as Record<LifeName, MeasuredLife>;

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-start-')));
  lives.cold = await runLife(world, undefined, { places: 1_000 });
  lives.quiet = await runLife(world);
  world.change();
  lives.changed = await runLife(world);
}, 120_000);

afterAll(() => closeWorld(world));

/** Looks, work and writes: what Overdeck sent on its own. */
const sentBy = ({ automatic, work = 0, writes }: { automatic: number; work?: number; writes: number }): number => automatic + work + writes;

/** Rows are `<count> <quiet|changed>/<caller>`. */
function readCeilings(): Map<string, number> {
  const rows = readFileSync(CEILINGS_FILE, 'utf-8').split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));
  return new Map(rows.map((row) => {
    const [count, key] = row.trim().split(/\s+/);
    return [key!, Number(count)];
  }));
}

/** One text for each caller that sent more than its ceiling; without a row the ceiling is 0. */
function overCeiling(name: 'quiet' | 'changed', { received }: MeasuredLife, ceilings: ReadonlyMap<string, number>): string[] {
  const byCaller = Map.groupBy(received, ({ call }) => call?.caller ?? 'no door');
  return [...byCaller].flatMap(([caller, requests]) => {
    const ceiling = ceilings.get(`${name}/${caller}`) ?? 0;
    if (requests.length <= ceiling) return [];
    return [`${caller} sent ${requests.length} requests in the ${name} start, and its ceiling is ${ceiling}:\n${requests.map(({ from, what }) => `  ${from}: ${what}`).join('\n')}`];
  });
}

describe('a start of the server and its Deacon', () => {
  it.each(['close-out', 'pipeline-membership', 'pr-facts', 'ci-repair', 'pr-sync', 'github-state'])('wakes %s when nothing is known yet', (caller) => {
    const sent = lives.cold.report.callers.filter((row) => row.caller === caller).reduce((sum, row) => sum + sentBy(row), 0);
    expect(sent).toBeGreaterThan(0);
  });

  it.each(['quiet', 'changed'] as const)('stays below the ceiling of every caller: %s', (name) => {
    const over = overCeiling(name, lives[name], readCeilings());
    expect(over, over.join('\n')).toEqual([]);
  });

  it.each(['quiet', 'changed'] as const)('has at most 20 looks, and the limit refuses none: %s (PAN-7520)', (name) => {
    expect(lives[name].report.automatic).toBeLessThanOrEqual(20);
    expect(lives[name].report.refused).toBe(0);
  });

  /** One at a time, opened anew only when it is needed. Always the same number here; one is left for a change of the order. */
  it.each([['quiet', 2], ['changed', 3], ['cold', 5]] as const)('opens few connections: %s at most %i (PAN-7755)', (name, most) => {
    expect(lives[name].report.connections).toBeLessThanOrEqual(most);
  });

  it('names the caller, the count, the ceiling and the requests when one is passed, and lets no caller in without a row', () => {
    const ceilings = readCeilings();
    const sent = lives.changed.received.filter(({ call }) => call?.caller === 'github-state').length;
    ceilings.set('changed/github-state', sent - 1);
    ceilings.delete('changed/issue-poller');
    const over = overCeiling('changed', lives.changed, ceilings);
    expect(over).toHaveLength(2);
    expect(over.find((text) => text.startsWith('github-state'))).toMatch(new RegExp(`^github-state sent ${sent} requests in the changed start, and its ceiling is ${sent - 1}:\\n  server: POST graphql .*query Pulse`));
    expect(over.find((text) => text.startsWith('issue-poller'))).toMatch(/its ceiling is 0:\n {2}server: GET \/repos\/acme\/r1\/issues/);
  });

  it.each(['cold', 'quiet', 'changed'] as const)('records each request once, under the caller and the process that sent it: %s', (name) => {
    const { report, received } = lives[name];
    expect(report).toMatchObject({ outsideDoor: 0, deliberate: 0, estimated: false, enforced: true });
    const misplaced = received.filter(({ call, from }) => call === null || call.from !== from)
      .map(({ call, from, what }) => `${from} sent, ${call ? `${call.from} counted for ${call.caller}` : 'no door counted'}: ${what}`);
    expect(misplaced, misplaced.join('\n')).toEqual([]);
    const count = (rows: Array<[key: string, count: number]>) => Object.fromEntries(rows.filter(([, sent]) => sent > 0).sort());
    const byGitHub = Map.groupBy(received, ({ call, from }) => `${from} ${call!.caller}`);
    expect(count(report.callers.map((row) => [`${row.from} ${row.caller}`, sentBy(row)])))
      .toEqual(count([...byGitHub].map(([key, requests]) => [key, requests.length])));
    expect(sentBy(report)).toBe(received.length);
  });

  it.each(['cold', 'quiet', 'changed'] as const)('starts no gh for a read: %s', (name) => {
    expect(lives[name].received.filter(({ what }) => what.startsWith('gh ')).map(({ what }) => what)).toEqual([]);
  });

  it.each(['cold', 'quiet', 'changed'] as const)('sends every request of the Deacon through the server: %s', (name) => {
    const { received } = lives[name];
    const direct = received.filter(({ from, forwarded }) => (from === 'deacon') !== forwarded).map(({ from, what }) => `${from}: ${what}`);
    expect(direct).toEqual([]);
    if (name === 'cold') expect(received.some(({ forwarded }) => forwarded)).toBe(true);
  });

  it('asks only the made-up GitHub, and nothing that it cannot answer', () => {
    expect(world.strays, world.strays.join('\n')).toEqual([]);
    expect(world.unknown, world.unknown.join('\n')).toEqual([]);
  });
});
