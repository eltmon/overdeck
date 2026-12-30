/**
 * PAN-7684: which sleeping projects rest, that is: are left out of all periodic
 * checks (`lib/projects/resting.ts`). A person puts a project to sleep
 * (`project-personal.ts`); while work goes on in it, or a page shows it, it is
 * checked as before, and `stillRuns` says why.
 *
 * A look each minute, and one right after a person changed something. It asks
 * no other host. What cannot be read counts as a reason to stay awake.
 */
import { stat } from 'node:fs/promises';

import { SLEEP_BLOCKERS, type SleepBlocker } from '@overdeck/contracts';

import { lastPipelineStep, pipelineJournalPath, tryReadPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { writeStaysLocalBlock } from '../../../lib/git/stays-local-block.js';
import { listProjectPersonal } from '../../../lib/overdeck/project-personal.js';
import { resolveProjectReposForIssue } from '../../../lib/project-repos.js';
import { issueTrackerOf } from '../../../lib/project-tracker-type.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { NOTHING_RESTS, setResting } from '../../../lib/projects/resting.js';
import { listWorkspaces } from '../../../lib/workspaces/resolver.js';
import { issuesAtWork, readSource, readWork, repositoryFactsSources, type WorkSources } from './repository-facts.js';

const LOOK_EVERY_MS = 60_000;
/** Longer than a few looks that fail to run, and short enough that a stuck one ends the rest. */
const VALID_MS = 5 * 60_000;
/** The time between two steps of a ticket in which its project stays awake, such as before a review starts. */
const YOUNG_TICKET_MS = 24 * 60 * 60_000;

export interface ProjectSleepState {
  sinceMs: number;
  /** What keeps it awake, in the order of `SLEEP_BLOCKERS`. Empty: it rests. */
  stillRuns: SleepBlocker[];
}

/** The projects of a ticket: its home, and every member of a ticket that spans several. */
function projectsOfIssue(issueId: string): string[] {
  return (resolveProjectReposForIssue(issueId) ?? []).map((repo) => repo.projectKey);
}

/** The projects of the tickets whose last pipeline step is less than a day old. */
async function projectsWithYoungTickets(nowMs: number): Promise<string[]> {
  const found = await Promise.all(listWorkspaces().map(async ({ path, issueId, projectId }): Promise<string[]> => {
    const file = await stat(pipelineJournalPath(path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (!file || nowMs - file.mtimeMs >= YOUNG_TICKET_MS) return [];
    const entries = tryReadPipelineJournal(path);
    if (entries === null) throw new Error(`the journal of ${path} cannot be read`);
    const step = lastPipelineStep(entries);
    if (!step || nowMs - Date.parse(step.at) >= YOUNG_TICKET_MS) return [];
    return [projectId, ...(issueId ? projectsOfIssue(issueId) : [])];
  }));
  return found.flat();
}

const defaultDeps = {
  ...repositoryFactsSources,
  personal: listProjectPersonal as () => ReturnType<typeof listProjectPersonal>,
  /** The keys of the projects that have their tickets in Linear. */
  linearProjects: async (): Promise<string[]> => (await listProjectsAsync()).filter(({ config }) => issueTrackerOf(config) === 'linear').map(({ key }) => key),
  issuesAtWork,
  projectsOfIssue,
  projectsWithYoungTickets,
};
export type ProjectSleepDeps = typeof defaultDeps & WorkSources;

let sleeping: ReadonlyMap<string, ProjectSleepState> = new Map();
let failure: string | null = null;

/** Every sleeping project as of the last look, by registry key. */
export function sleepingProjects(): ReadonlyMap<string, ProjectSleepState> {
  return sleeping;
}

async function look(deps: ProjectSleepDeps): Promise<void> {
  const nowMs = Date.now();
  const sleepers = deps.personal().flatMap((row) => (row.asleepAtMs === null ? [] : [{ key: row.key, sinceMs: row.asleepAtMs }]));
  if (sleepers.length === 0) {
    sleeping = new Map();
    setResting(NOTHING_RESTS, VALID_MS);
    return;
  }

  const [projects, linear, work, tickets, young] = await Promise.all([
    readSource('the repositories of the projects', deps.projectRepositories),
    readSource('the Linear projects', deps.linearProjects),
    readWork(nowMs, deps),
    // The other projects of a ticket that spans several.
    readSource('the tickets at work', async () => {
      const { agent, merge } = await deps.issuesAtWork();
      return { agent: agent.flatMap(deps.projectsOfIssue), merge: merge.flatMap(deps.projectsOfIssue) };
    }),
    readSource('the pipeline of the tickets', () => deps.projectsWithYoungTickets(nowMs)),
  ]);
  const isUnknown = projects === null || tickets === null || young === null || work.onScreen === null || work.isUnknown;

  const lower = (names: readonly string[] | null) => new Set(names?.map((name) => name.toLowerCase()));
  const [watched, waitedOn] = [lower(work.watched), lower(work.waitedOn)];
  const holds = (blocker: SleepBlocker, key: string): boolean => {
    const oneOf = (names: ReadonlySet<string>) => (projects?.get(key) ?? []).some((name) => names.has(name.toLowerCase()));
    switch (blocker) {
      case 'agent': return Boolean(work.agents?.includes(key) || tickets?.agent.includes(key));
      case 'merge': return Boolean(work.merges?.includes(key) || tickets?.merge.includes(key));
      case 'batch': return Boolean(work.batches?.includes(key));
      case 'pipeline': return Boolean(young?.includes(key));
      case 'watched': return oneOf(watched);
      case 'waited-on': return oneOf(waitedOn);
      case 'on-screen': return Boolean(work.onScreen?.includes(key));
      case 'not-known': return isUnknown;
    }
  };
  // A removed project keeps its row, and is not checked anyway.
  sleeping = new Map(sleepers.filter(({ key }) => projects === null || projects.has(key))
    .map(({ key, sinceMs }) => [key, { sinceMs, stillRuns: SLEEP_BLOCKERS.filter((blocker) => holds(blocker, key)) }]));

  const rests = (key: string) => sleeping.get(key)?.stillRuns.length === 0;
  const awake = lower([...projects ?? []].filter(([key]) => !rests(key)).flatMap(([, names]) => names));
  const resting = [...sleeping.keys()].filter(rests);
  setResting({
    projects: resting,
    // Another project of the repository can be awake.
    repositories: [...lower(resting.flatMap((key) => projects?.get(key) ?? []))].filter((name) => !awake.has(name)),
    linear: linear !== null && linear.length > 0 && linear.every(rests),
  }, VALID_MS);
}

async function safeLook(over: Partial<ProjectSleepDeps>): Promise<void> {
  try {
    writeStaysLocalBlock(); // PAN-8021: projects.yaml may have been edited by hand.
    await look({ ...defaultDeps, ...over });
    failure = null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason !== failure) console.warn(`[project-sleep] nothing rests, because the look failed: ${reason}`);
    failure = reason;
    sleeping = new Map([...sleeping].map(([key, state]) => [key, { ...state, stillRuns: ['not-known'] }]));
    setResting(NOTHING_RESTS, VALID_MS);
  }
}

let looking: Promise<void> | null = null;
let next: Promise<void> | null = null;

/** Looks now. During a look, another one follows it, because that one may have read before the change. Never rejects. */
export function lookAtSleep(over: Partial<ProjectSleepDeps> = {}): Promise<void> {
  if (looking) {
    next ??= looking.then(() => {
      next = null;
      return lookAtSleep(over);
    });
    return next;
  }
  looking = safeLook(over).finally(() => { looking = null; });
  return looking;
}

/** Also in a peer dashboard, whose own loops ask the same rule. Returns the stop function. */
export function startProjectSleep(): () => void {
  void lookAtSleep();
  const timer = setInterval(() => void lookAtSleep(), LOOK_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function resetProjectSleepForTests(): void {
  sleeping = new Map();
  failure = null;
  setResting(NOTHING_RESTS, 0);
}
