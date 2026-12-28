/** PAN-7499, PAN-7682: the first start of a home that knows nothing, and when each part of each project is there. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TicketsBeingRead } from '@overdeck/contracts';
import { expect } from 'vitest';

import { PROJECT_PARTS, START_CAUSES, type ProjectPart } from './github-start-causes.js';
import { closeWorld, MINUTE, openWorld, prefixOf, REPOSITORIES, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const DAY = 24 * 60 * MINUTE;
let world: StartWorld | null = null;
/** After each test. */
export async function endFirstStart(): Promise<void> {
  if (world) await closeWorld(world);
  world = null;
}

/** Overdeck starts again in the same home. */
export const nextStart = (): Promise<MeasuredLife> => runLife(world!);

export interface FirstStart {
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
export async function firstStart(projects: number, minutes: number, { moreTickets = 0, opened }: { moreTickets?: number; opened?: Opened } = {}): Promise<FirstStart> {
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
