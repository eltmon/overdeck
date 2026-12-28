/**
 * PAN-7682: the first start with many projects, of which a page shows the last one. Apart from `github-start-new-user.test.ts`,
 * because each start leaves its modules in the process and makes the next one slower.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { PROJECT_PARTS, type ProjectPart } from './github-start-causes.js';
import { endFirstStart, firstStart } from './github-start-first.js';
import type { MeasuredLife } from './github-start-world.js';

afterEach(endFirstStart);

describe('the first start with an open project', { timeout: 60_000 }, () => {
  /** How often a caller was refused in the first 5 minutes. */
  const refusals = ({ report }: MeasuredLife, caller: string) => report.callers.reduce((sum, row) => sum + (row.caller === caller ? row.refused : 0), 0);

  // The largest world goes first: each start leaves its modules in the process, and makes the next one slower.
  // In 5 runs of each its tickets came at second 4, its lists by 5 and its CI runs at 121; without the order at 336, 486 and
  // 542 with 11 projects. With 100, the poller was refused 93 times and the lists 106 times.
  // A limit of its own: with 100 projects 11 seconds alone, and 41 seen on CI, where other start tests run beside it.
  it.each([[100, 5], [11, 6]])('with %i projects, and a page that shows the last one from second 3: its tickets and lists come first, and its CI runs before those of the rest', { timeout: 180_000 }, async (projects, minutes) => {
    const { life, there } = await firstStart(projects, minutes, { opened: { at: 3, used: false } });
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
});
