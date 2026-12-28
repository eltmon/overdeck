/**
 * PAN-7680: how old what the server knows about each project is, in words.
 *
 * A time comes from the server's clock, and a phone's clock can differ, so an
 * age is `body.asOf - at` plus the time since this page got the body.
 */
import { useQuery } from '@tanstack/react-query';
import { OLD_FACT_MS, type CheckedFact, type CheckPlan, type KindReason, type ProjectFreshness, type ProjectFreshnessBody } from '@overdeck/contracts';

import { useNow } from '../hooks/useNow';
import { fetchWithTimeout } from './apiFetch';
import { usePageStatusPolling } from './pageStatusPush';
import { formatStamp } from './restartRecoveryCopy';

export const PROJECT_FRESHNESS_QUERY_KEY = ['project-freshness'] as const;

async function fetchProjectFreshness(signal: AbortSignal): Promise<ProjectFreshnessBody> {
  const res = await fetchWithTimeout('/api/registered-projects/freshness', { signal });
  if (!res.ok) throw new Error(`GET /api/registered-projects/freshness → ${res.status}`);
  const body = await res.json() as ProjectFreshnessBody | null;
  if (typeof body?.asOf !== 'number' || !Array.isArray(body.projects)) throw new Error('Invalid answer about the age of the projects');
  return body;
}

export interface ProjectsFreshness {
  /** Empty before the first answer, and against an older server. */
  projects: readonly ProjectFreshness[];
  /** Now, on the server's clock. */
  nowMs: number;
}

const NOTHING: ProjectsFreshness = { projects: [], nowMs: 0 };

/** `enabled` false: there is no project to tell about, so the server is not asked. */
export function useProjectsFreshness(enabled: boolean): ProjectsFreshness {
  const { data, dataUpdatedAt } = useQuery({
    queryKey: PROJECT_FRESHNESS_QUERY_KEY,
    queryFn: ({ signal }) => fetchProjectFreshness(signal),
    ...usePageStatusPolling('projectFreshness', 60_000),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
  const now = useNow(30_000).getTime();
  return data ? { projects: data.projects, nowMs: data.asOf + Math.max(0, now - dataUpdatedAt) } : NOTHING;
}

export function useProjectFreshness(key: string | undefined): { project: ProjectFreshness | undefined; nowMs: number } {
  const { projects, nowMs } = useProjectsFreshness(key !== undefined);
  return { project: projects.find((project) => project.key === key), nowMs };
}

const counted = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** `ms` is an age. A time slightly in the future, from another clock, is now. */
export function agoWords(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${counted(minutes, 'minute')} ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${counted(hours, 'hour')} ago` : `${counted(Math.floor(hours / 24), 'day')} ago`;
}

/** How old the data of a project with a gap is. */
export interface GapAge {
  /** "checked 5 hours ago" for its oldest fact, or "never checked". */
  checked: string;
  failed: boolean;
}

/** Null for a project whose facts are young enough for a total. */
export function gapAge(project: ProjectFreshness | undefined, nowMs: number): GapAge | null {
  if (!project?.gap) return null;
  const times = Object.values(project.facts).map((fact) => fact.at);
  const checked = times.includes(null) ? 'never checked' : `checked ${agoWords(nowMs - Math.min(...times as number[]))}`;
  return { checked, failed: project.gap === 'failed' };
}

export interface FreshnessPart {
  text: string;
  failed: boolean;
}

function checkedWords({ at, failure }: CheckedFact, nowMs: number): string {
  const checked = at === null ? null : `checked ${agoWords(nowMs - at)}`;
  if (failure) return checked ? `could not be checked, last ${checked}` : 'could not be checked';
  return checked ?? 'never checked';
}

function mainWords(main: NonNullable<ProjectFreshness['facts']['main']>, nowMs: number): string {
  if (main.failure || main.changedAt === null) return checkedWords(main, nowMs);
  const changed = `changed ${agoWords(nowMs - main.changedAt)}`;
  return main.at !== null && nowMs - main.at > OLD_FACT_MS ? `${changed}, as of ${agoWords(nowMs - main.at)}` : changed;
}

/** What the line says, one part for each fact; issues and pull requests share one when their words are the same. */
export function freshnessParts({ facts: { issues, pullRequests, main } }: ProjectFreshness, nowMs: number): FreshnessPart[] {
  const parts: FreshnessPart[] = [];
  const add = (name: string, words: string, fact: CheckedFact) => parts.push({ text: `${name} ${words}`, failed: fact.failure !== null });
  const issueWords = issues && checkedWords(issues, nowMs);
  const pullRequestWords = pullRequests && checkedWords(pullRequests, nowMs);
  if (issues && pullRequests && issueWords === pullRequestWords) {
    add('Issues and pull requests', issueWords!, issues);
  } else {
    if (issues) add('Issues', issueWords!, issues);
    if (pullRequests) add('Pull requests', pullRequestWords!, pullRequests);
  }
  if (main) add(main.branch, mainWords(main, nowMs), main);
  return parts;
}

const REASON_WORDS: Record<KindReason, string> = {
  agent: 'an agent works in it',
  merge: 'a merge is under way',
  batch: 'a merge batch is under way',
  watched: 'somebody follows one of its pull requests',
  'waited-on': 'something waits for an answer from GitHub',
  'open-pull-request': 'it has an open pull request and sends no events',
  'not-known': 'Overdeck cannot tell whether work is under way',
  'on-screen': 'it is open on a page',
  starred: 'you starred it',
  used: 'you used it in the last 7 days',
  'no-events': 'it sends no events',
  none: 'nothing is under way in it',
};

function planSentence({ everyMs, reason }: CheckPlan): string {
  const minutes = Math.round(everyMs / 60_000);
  const [count, unit] = minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  // A newer server can know a reason that this page does not.
  const why = REASON_WORDS[reason] ? `, because ${REASON_WORDS[reason]}` : '';
  return `Planned pace: every ${count === 1 ? unit : counted(count, unit)}${why}. Overdeck does not use this pace yet.`;
}

const stamp = (ms: number): string => formatStamp(new Date(ms).toISOString());

/** The exact times, the repositories, why a read failed, and the plan. */
export function freshnessTooltip({ facts: { issues, pullRequests, main }, repositories, plan }: ProjectFreshness): string {
  const line = (name: string, { at, failure }: CheckedFact, changedAt: number | null = null) => [
    `${name}: ${at === null ? 'never checked' : `last checked ${stamp(at)}`}`,
    ...(changedAt === null ? [] : [`newest commit ${stamp(changedAt)}`]),
    ...(failure ? [`could not be checked: ${failure.reason}`] : []),
  ].join(', ');
  return [
    ...(issues ? [line('Issues', issues)] : []),
    ...(pullRequests ? [line('Pull requests', pullRequests)] : []),
    ...(main ? [line(main.branch, main, main.changedAt)] : []),
    ...(repositories.length > 0 ? [`${repositories.length === 1 ? 'Repository' : 'Repositories'}: ${repositories.join(', ')}`] : []),
    ...(plan ? [planSentence(plan)] : []),
  ].join('\n');
}
