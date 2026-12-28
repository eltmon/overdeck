/**
 * PAN-7499: the first start of somebody who just installed Overdeck, while the limit for looks acts. There is no exception
 * for it. So this holds what such a person sees and when: the lists of a few projects at once, and those of many projects or
 * of a very long list some minutes later. The project that a page shows comes first: `github-start-open-project.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { PROJECT_PARTS, START_CAUSES, type ProjectPart } from './github-start-causes.js';
import { endFirstStart, firstStart, nextStart, type FirstStart } from './github-start-first.js';
import { REPOSITORIES } from './github-start-world.js';

afterEach(endFirstStart);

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
    const next = await nextStart();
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

  // A limit of its own: 14 seconds alone, but over 60 seen on CI, where other start tests run beside it.
  it('with 3000 tickets in one project: nearly half at once, the newest among them, all within 7 minutes, and none goes away meanwhile', { timeout: 180_000 }, async () => {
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
