/**
 * PAN-7499: the first start of somebody who just installed Overdeck, while the limit for looks acts. There is no exception
 * for it. So this holds what such a person sees and when: the lists of a few projects at once, and those of many projects or
 * of a very long list some minutes later. Tickets 7682 and 7683 make the open project come first.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { closeWorld, MINUTE, openWorld, REPOSITORIES, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const DAY = 24 * 60 * MINUTE;
let world: StartWorld | null = null;
afterEach(async () => {
  if (world) await closeWorld(world);
  world = null;
});

interface FirstStart {
  life: MeasuredLife;
  /** After how many seconds each project had its tickets, its pull requests with their checks, and the state of main. */
  there: { tickets: number[]; pullRequests: number[]; main: number[] };
  /** How many tickets were shown, second by second. */
  shown: number[];
}

/** The first start with so many projects. The first one has so many tickets more. */
async function firstStart(projects: number, minutes: number, moreTickets = 0): Promise<FirstStart> {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-new-user-')), projects);
  const from = Date.now(); // wall-clock-ok: the faked clock
  world.issues.get(REPOSITORIES[0]!)!.push(...Array.from({ length: moreTickets }, (_, i) => ({
    number: 10_000 + i, state: 'open' as const, labels: [], updatedAt: new Date(from - 80 * DAY + i * MINUTE).toISOString(),
  })));
  const names = REPOSITORIES.slice(0, projects);
  const there = { tickets: names.map(() => Infinity), pullRequests: names.map(() => Infinity), main: names.map(() => Infinity) };
  const shown: number[] = [];
  const life = await runLife(world, async () => {
    const { gitHubLocalState } = await import('../../src/lib/github-state/local-state.js');
    const { getSharedIssueService } = await import('../../src/dashboard/server/services/issue-service-singleton.js');
    const timer = setInterval(() => {
      const second = Math.round((Date.now() - from) / 1_000); // wall-clock-ok: the faked clock
      const rows = getSharedIssueService().getCachedTrackerIssues() as Array<{ identifier: string }>;
      shown.push(rows.length);
      for (const [index, name] of names.entries()) {
        const note = (what: keyof typeof there, isThere: boolean | undefined) => { if (isThere) there[what][index] = Math.min(there[what][index]!, second); };
        note('tickets', rows.some(({ identifier }) => identifier.startsWith(`ST${String.fromCharCode(65 + index)}-`)));
        note('pullRequests', gitHubLocalState()?.openPullRequests(name)?.value.every((pr) => pr.checksRead));
        note('main', gitHubLocalState()?.defaultBranch(name) !== null && gitHubLocalState()?.defaultBranch(name) !== undefined);
      }
    }, 1_000);
    return () => clearInterval(timer);
  }, { minutes });
  return { life, there, shown };
}

describe('the first start of a new user', { timeout: 60_000 }, () => {
  it.each([1, 2, 3])('with %i projects: tickets, pull requests, checks and main are there within 5 seconds', async (projects) => {
    const { life, there } = await firstStart(projects, 7);
    expect(Math.max(...there.tickets, ...there.pullRequests, ...there.main), JSON.stringify(there)).toBeLessThanOrEqual(5);
    expect(life.report).toMatchObject({ enforced: true });
    expect(life.report.automatic).toBeLessThanOrEqual(20);
    if (projects === 1) expect(life.report.refused).toBe(0);
    // The next start knows everything.
    const next = await runLife(world!);
    expect(next.report.automatic).toBeLessThanOrEqual(20);
    expect(next.report.refused).toBe(0);
  });

  it('with 11 projects: pull requests and main at once, and the last tickets within 6 minutes', async () => {
    const { life, there } = await firstStart(11, 7);
    expect(Math.max(...there.pullRequests, ...there.main), JSON.stringify(there)).toBeLessThanOrEqual(5);
    expect(there.tickets.filter((second) => second <= 5).length, JSON.stringify(there)).toBeGreaterThanOrEqual(8);
    expect(Math.max(...there.tickets), JSON.stringify(there)).toBeLessThanOrEqual(360);
    expect(life.report.automatic).toBeLessThanOrEqual(20);
  });

  it('with 3000 tickets in one project: more than half at once, all within 7 minutes, and none goes away meanwhile', async () => {
    const { shown } = await firstStart(1, 8, 3_000);
    const all = shown.at(-1)!;
    expect(all).toBeGreaterThanOrEqual(3_000);
    expect(shown[4]!).toBeGreaterThan(all / 2);
    expect(shown.indexOf(all)).toBeLessThanOrEqual(7 * 60);
    expect(shown.every((count, i) => i === 0 || count >= shown[i - 1]!)).toBe(true);
  });
});
