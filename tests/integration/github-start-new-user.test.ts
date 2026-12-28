/**
 * PAN-7499: the first start of somebody who just installed Overdeck, while the limit for looks acts. There is no exception
 * for it. So this holds what such a person sees and when: the lists of a few projects at once, and those of many projects or
 * of a very long list some minutes later. The project that a page shows comes first (PAN-7682).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TicketsBeingRead } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { PROJECT_PARTS, START_CAUSES, type ProjectPart } from './github-start-causes.js';
import { closeWorld, MINUTE, openWorld, prefixOf, REPOSITORIES, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const DAY = 24 * 60 * MINUTE;
let world: StartWorld | null = null;
afterEach(async () => {
  if (world) await closeWorld(world);
  world = null;
});

interface FirstStart {
  life: MeasuredLife;
  /** After how many seconds each project had each part: its tickets, its pull requests with their checks, ... */
  there: Record<ProjectPart, number[]>;
  /** What each project said while its pipeline lists were missing, and since which second. */
  said: string[];
  /** How many tickets were shown, second by second. */
  shown: number[];
  /** After how many seconds the ticket that changed last was there. */
  newestAt: number;
  /** What the pages were told of lists that are not read to their end, and when. */
  told: Array<TicketsBeingRead & { second: number }>;
}

/** A page shows the last project from second `at` on, and tells it every 40 seconds. `used`: a person clicked it there. */
interface Opened { at: number; used: boolean }

/** The first start with so many projects. The first one has so many tickets more. */
async function firstStart(projects: number, minutes: number, { moreTickets = 0, opened }: { moreTickets?: number; opened?: Opened } = {}): Promise<FirstStart> {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-new-user-')), projects);
  const from = Date.now(); // wall-clock-ok: the faked clock
  world.issues.get(REPOSITORIES[0]!)!.push(...Array.from({ length: moreTickets }, (_, i) => ({
    number: 10_000 + i, state: 'open' as const, labels: [], updatedAt: new Date(from - 80 * DAY + i * MINUTE).toISOString(),
  })));
  const names = REPOSITORIES.slice(0, projects);
  const there = Object.fromEntries(PROJECT_PARTS.map((part) => [part, names.map(() => Infinity)])) as FirstStart['there'];
  const said = new Set<string>();
  const shown: number[] = [];
  const told: FirstStart['told'] = [];
  let newestAt = Infinity;
  const life = await runLife(world, async () => {
    const { gitHubLocalState } = await import('../../src/lib/github-state/local-state.js');
    const { getSharedIssueService } = await import('../../src/dashboard/server/services/issue-service-singleton.js');
    const { getResourceScan } = await import('../../src/dashboard/server/services/resource-discovery.js');
    const { getEventStore } = await import('../../src/dashboard/server/event-store.js');
    const { listConversationPullRequests } = await import('../../src/lib/overdeck/conversation-pull-requests.js');
    const { noteOpenProjects } = await import('../../src/dashboard/server/services/open-projects.js');
    const withCi = new Set<string>();
    const stopEvents = getEventStore().subscribe(({ type, payload }) => { if (type === 'project.ci_head_observed') withCi.add((payload as { projectKey: string }).projectKey); });
    const timer = setInterval(() => {
      const second = Math.round((Date.now() - from) / 1_000); // wall-clock-ok: the faked clock
      if (opened && second >= opened.at && (second - opened.at) % 40 === 0) {
        const last = [`r${projects}`];
        noteOpenProjects({ page: 'tab', seq: second, projects: last, used: opened.used && second === opened.at ? last : [] }, Date.now()); // wall-clock-ok: the faked clock
      }
      const scans = getResourceScan().projects;
      const rows = getSharedIssueService().getCachedTrackerIssues() as Array<{ identifier: string }>;
      shown.push(rows.length);
      if (rows.some(({ identifier }) => identifier === `STA-${10_000 + moreTickets - 1}`)) newestAt = Math.min(newestAt, second);
      for (const list of getSharedIssueService().ticketReads.current()) told.push({ ...list, second });
      for (const [index, name] of names.entries()) {
        const scan = scans[`r${index + 1}`];
        const note = (what: ProjectPart, isThere: boolean | undefined) => { if (isThere) there[what][index] = Math.min(there[what][index]!, second); };
        note('tickets', rows.some(({ identifier }) => identifier.startsWith(`${prefixOf(index)}-`)));
        note('pullRequests', gitHubLocalState()?.openPullRequests(name)?.value.every((pr) => pr.checksRead));
        note('pipelineLists', scan?.state === 'ready');
        // Only the first project has a conversation with pull requests of its own.
        note('linkedPullRequests', index > 0 || listConversationPullRequests('linked').every(({ snapshot }) => snapshot));
        note('ciOfMain', withCi.has(`r${index + 1}`));
        if (scan && scan.state !== 'ready') said.add(`${scan.state}${scan.nextTryAt ? ' until' : ''}`);
        note('main', gitHubLocalState()?.defaultBranch(name) !== null && gitHubLocalState()?.defaultBranch(name) !== undefined);
      }
    }, 1_000);
    return () => { clearInterval(timer); stopEvents(); };
  }, { minutes });
  // Whoever asks something new says which part of a project it brings, and so when a new user has it.
  const looks = life.received.flatMap(({ call, by }) => (call?.class === 'background' || call?.class === 'pulse' ? [{ caller: call.caller, by }] : []));
  const parts = looks.map(({ caller, by }) => ({ look: `${caller} ${by}`, cause: START_CAUSES.find((cause) => cause.caller === caller && by.split('<').includes(cause.by)) }));
  const unknown = parts.filter(({ cause }) => cause?.part === undefined).map(({ look }) => look);
  expect(unknown.length, `not in START_CAUSES, or without a part:\n${unknown.join('\n')}`).toBe(0);
  return { life, there, said: [...said], shown, newestAt, told };
}

describe('the first start of a new user', { timeout: 60_000 }, () => {
  it('every cause of a look names the part of a project that it brings, and each part has one', () => {
    expect(START_CAUSES.filter(({ part }) => part !== null && !PROJECT_PARTS.includes(part))).toEqual([]);
    // `main` comes with the pull requests, in the pulse.
    expect(PROJECT_PARTS.filter((part) => part !== 'main' && !START_CAUSES.some((cause) => cause.part === part))).toEqual([]);
  });

  /** The last second in which a part came, for all projects. */
  const last = (there: FirstStart['there']) => Object.fromEntries(PROJECT_PARTS.map((part) => [part, Math.max(...there[part])])) as Record<ProjectPart, number>;

  it.each([1, 2, 3])('with %i projects: everything but the CI runs of main and old linked pull requests is there within 5 seconds, and nothing counts as failed', async (projects) => {
    const { life, there, said } = await firstStart(projects, 7);
    const { ciOfMain, linkedPullRequests, ...atOnce } = last(there);
    expect(Math.max(...Object.values(atOnce)), JSON.stringify(there)).toBeLessThanOrEqual(5);
    // They are asked for after 2 minutes at the earliest. With one project they have a place in the start.
    expect(ciOfMain, JSON.stringify(there)).toBeLessThanOrEqual(projects === 1 ? 125 : 360);
    expect(linkedPullRequests, JSON.stringify(there)).toBeLessThanOrEqual(360);
    expect(said).toEqual(['waiting']);
    expect(life.report).toMatchObject({ enforced: true });
    expect(life.report.automatic).toBeLessThanOrEqual(20);
    if (projects === 1) expect(life.report.refused).toBe(0);
    // The next start knows everything.
    const next = await runLife(world!);
    expect(next.report.automatic).toBeLessThanOrEqual(20);
    expect(next.report.refused).toBe(0);
  });

  // In 5 runs, and with the chance of a late try fixed at 0, 0.05, 0.5 and 0.999, the tickets came by second 443, and the
  // lists and the CI runs by 712: they come with the steps of the rotation. The others wait for room, so only two are there at once.
  it('with 11 projects: every part comes within 12 minutes, and until then each project says that it waits and until when', async () => {
    const { life, there, said, told } = await firstStart(11, 13);
    const { tickets, pullRequests, main, pipelineLists, ciOfMain, linkedPullRequests } = last(there);
    expect(Math.max(pullRequests, main), JSON.stringify(there)).toBeLessThanOrEqual(5);
    expect(there.tickets.filter((second) => second <= 5).length, JSON.stringify(there)).toBe(2);
    expect(tickets, JSON.stringify(there)).toBeLessThanOrEqual(487);
    expect(Math.max(pipelineLists, ciOfMain, linkedPullRequests), JSON.stringify(there)).toBeLessThanOrEqual(720);
    expect(said).toEqual(['waiting', 'waiting until']);
    // Those whose tickets are not there yet are named, and never as empty.
    expect(new Set(told.filter(({ second }) => second === 60).map(({ repository }) => repository))).toEqual(new Set(REPOSITORIES.slice(0, 11).filter((_, i) => there.tickets[i]! > 60)));
    expect(life.report.automatic).toBeLessThanOrEqual(20);
  });

  /** How often a caller was refused in the first 5 minutes. */
  const refusals = ({ report }: MeasuredLife, caller: string) => report.callers.reduce((sum, row) => sum + (row.caller === caller ? row.refused : 0), 0);

  // In 5 runs of each its tickets came at second 4, its lists by 5 and its CI runs at 121; without the order at 336, 486 and
  // 542 with 11 projects. With 100, the poller was refused 93 times and the lists 106 times.
  it.each([11, 100])('with %i projects, and a page that shows the last one from second 3: its tickets and lists come first, and its CI runs before those of the rest', async (projects) => {
    const { life, there } = await firstStart(projects, 6, { opened: { at: 3, used: false } });
    const [rest, own] = [there.ciOfMain.slice(1, -1), PROJECT_PARTS.map((part) => [part, there[part].at(-1)!] as const)];
    const { tickets, pipelineLists, ciOfMain } = Object.fromEntries(own) as Record<ProjectPart, number>;
    expect(Math.max(tickets, pipelineLists), JSON.stringify(own)).toBeLessThanOrEqual(20);
    expect(ciOfMain, JSON.stringify(own)).toBeLessThanOrEqual(134);
    expect(ciOfMain, JSON.stringify(rest)).toBeLessThan(Math.min(...rest));
    expect(life.report.automatic).toBeLessThanOrEqual(20);
    expect([refusals(life, 'issue-poller'), refusals(life, 'pipeline-membership')]).toEqual([0, 0]);
  });

  // In 5 runs at second 11, 12 and 11.
  it('with 11 projects, and a person who opens the last one at second 10: its tickets, its lists and its CI runs are there by second 20', async () => {
    const { life, there } = await firstStart(11, 5, { opened: { at: 10, used: true } });
    expect(Math.max(...PROJECT_PARTS.map((part) => there[part].at(-1)!)), JSON.stringify(there)).toBeLessThanOrEqual(20);
    expect(life.report.automatic).toBeLessThanOrEqual(20);
  });

  it('with 3000 tickets in one project: nearly half at once, the newest among them, all within 7 minutes, and none goes away meanwhile', async () => {
    const { shown, newestAt, told } = await firstStart(1, 8, { moreTickets: 3_000 });
    const all = shown.at(-1)!;
    expect(all).toBeGreaterThanOrEqual(3_000);
    expect(shown[4]!).toBeGreaterThan(1_400);
    expect(shown.indexOf(all)).toBeLessThanOrEqual(7 * 60);
    expect(shown.every((count, i) => i === 0 || count >= shown[i - 1]!)).toBe(true);
    // The newest are there from the beginning, and until the last one is read the pages know how many of how many.
    expect(newestAt).toBeLessThanOrEqual(5);
    const [first, last] = [told.find(({ second }) => second === 10)!, told.at(-1)!];
    expect(first).toMatchObject({ repository: REPOSITORIES[0], prefix: 'STA', projectKeys: ['r1'], total: all });
    expect(first.read).toBe(shown[9]);
    expect(last.second).toBe(shown.indexOf(all));
  });

  // The lists are read 100 at a time too, each time from where the limit stopped them. With 3,000 tickets they came between
  // second 567 and 580, and the linked pull requests up to 631; that many take too long to simulate each time.
  it('with 1000 tickets in one project: every part within 12 minutes, and the lists go on where the limit stopped them', async () => {
    const { life, there, said } = await firstStart(1, 13, { moreTickets: 1_000 });
    const lists = life.received.filter(({ what }) => what.includes('query Membership'));
    // 10 pages and more, and not all at once: the limit cut the read off between them.
    const pages = lists.filter(({ what }) => what.includes('after:'));
    expect(pages.length).toBeGreaterThanOrEqual(10);
    expect(new Set(pages.map(({ at }) => Math.round(at / 1_000))).size).toBeGreaterThan(1);
    // Page one, and what changed meanwhile. More would be a read that began again.
    expect(lists.filter(({ what }) => what.includes('newest:'))).toHaveLength(2);
    expect(Math.max(...Object.values(last(there))), JSON.stringify(there)).toBeLessThanOrEqual(12 * 60);
    expect(said).toEqual(['waiting', 'waiting until']);
  });
});
