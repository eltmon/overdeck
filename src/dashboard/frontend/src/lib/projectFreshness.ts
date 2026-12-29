/**
 * PAN-7680: how old what the server knows about each project is, in words.
 *
 * A time comes from the server's clock, and a phone's clock can differ, so an
 * age is `body.asOf - at` plus the time since this page got the body.
 */
import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { OLD_FACT_MS, type CheckedFact, type CheckPlan, type KindReason, type ProjectFreshness, type ProjectFreshnessBody, type SleepBlocker } from '@overdeck/contracts';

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

/** What the server knows now, also for the pages that show it. Null when it does not answer. */
export async function readFreshnessNow(queryClient: QueryClient): Promise<ProjectFreshnessBody | null> {
  // A read that is on its way can be from before the change.
  await queryClient.cancelQueries({ queryKey: PROJECT_FRESHNESS_QUERY_KEY });
  return queryClient.fetchQuery({ queryKey: PROJECT_FRESHNESS_QUERY_KEY, queryFn: ({ signal }) => fetchProjectFreshness(signal), staleTime: 0, retry: false }).catch(() => null);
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

interface RefreshAnswer { project: ProjectFreshness; refreshed: boolean }

/** Checks a project now. The server needs up to 45 seconds. */
async function refreshProject(key: string): Promise<RefreshAnswer> {
  const res = await fetchWithTimeout('/api/registered-projects/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
    timeoutMs: 60_000,
  });
  const body = await res.json().catch(() => null) as (Partial<RefreshAnswer> & { error?: string }) | null;
  if (!res.ok || !body?.project) throw new Error(body?.error ?? `the server answered ${res.status}`);
  return { project: body.project, refreshed: body.refreshed === true };
}

/** Why a refresh checked nothing. */
function notRefreshedWords({ facts: { main, pullRequests, issues }, repositories, problem }: ProjectFreshness): string {
  if (problem?.kind === 'no-repository') return 'There is still no GitHub repository.';
  const failure = main?.failure ?? pullRequests?.failure ?? issues?.failure;
  return failure ? `Could not check: ${failure.reason}` : `${repositories.length > 0 ? 'GitHub' : 'The tracker'} has not answered yet.`;
}

/** After a refresh that checked something: the first fact that could not be checked (PAN-7902). Null when all were. */
function partFailedWords({ facts: { main, pullRequests, issues } }: ProjectFreshness): string | null {
  for (const [name, fact] of [[main?.branch, main], ['the pull requests', pullRequests], ['the issues', issues]] as const) {
    if (fact?.failure) return `Could not check ${name}: ${fact.failure.reason}`;
  }
  return null;
}

export interface RefreshNow {
  refresh: () => void;
  checking: boolean;
  /** What the last try did, beside the button; null while one runs, and some time after a success. */
  said: { text: string; failed: boolean } | null;
}

/** How long a success is shown. */
const SAID_MS = 60_000;

export function useRefreshNow(key: string): RefreshNow {
  const queryClient = useQueryClient();
  const { mutate, isPending, data, error, reset } = useMutation({
    mutationFn: () => refreshProject(key),
    retry: false,
    networkMode: 'always',
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PROJECT_FRESHNESS_QUERY_KEY }),
  });
  const problem = error ? `Could not check: ${error.message}` : !data ? null : data.refreshed ? partFailedWords(data.project) : notRefreshedWords(data.project);
  const isDone = data !== undefined && problem === null;
  useEffect(() => {
    if (!isDone) return undefined;
    const timer = setTimeout(reset, SAID_MS);
    return () => clearTimeout(timer);
  }, [isDone, reset]);
  const said = problem !== null ? { text: problem, failed: true } : isDone ? { text: 'Checked just now', failed: false } : null;
  return { refresh: () => mutate(), checking: isPending, said: isPending ? null : said };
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
  const checked = times.length === 0 || times.includes(null) ? 'never checked' : `checked ${agoWords(nowMs - Math.min(...times as number[]))}`;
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

/** PAN-7902: of which repositories only the own pull requests are shown. Null when all are. */
export function ownOnlyWords({ facts: { pullRequests }, repositories }: ProjectFreshness): string | null {
  const large = pullRequests?.ownOnly ?? [];
  if (large.length === 0) return null;
  if (repositories.length === 1) return 'Shows your own pull requests. This repository has more than 1000 open ones.';
  return `Shows only your own pull requests of ${large.join(' and ')}: ${large.length === 1 ? 'it has' : 'they have'} more than 1000 open ones.`;
}

const REASON_WORDS: Record<KindReason | SleepBlocker, string> = {
  agent: 'an agent works in it',
  merge: 'a merge is under way',
  batch: 'a merge batch is under way',
  pipeline: 'a ticket moved in the last 24 hours',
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

/** How often the details are read: branches, pull requests, plans and workspaces (PAN-7681). */
function planSentence({ kind, everyMs, reason }: CheckPlan): string {
  const minutes = Math.round(everyMs / 60_000);
  const [count, unit] = minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  // A newer server can know a reason that this page does not.
  const why = REASON_WORDS[reason] ? `, because ${REASON_WORDS[reason]}` : '';
  if (kind === 'work' || kind === 'open') return `Details are read every few minutes${why}.`;
  return `Details are read every ${count === 1 ? unit : counted(count, unit)}${why}. Opening the project reads them at once.`;
}

function sleepSentence({ sinceMs, stillRuns }: NonNullable<ProjectFreshness['sleep']>): string {
  const runs = stillRuns.map((reason) => REASON_WORDS[reason] ?? 'something runs in it');
  return `Asleep since ${stamp(sinceMs)}. ${runs.length > 0 ? `Still checked, because ${runs.join('; ')}.` : 'Overdeck does not check it by itself.'}`;
}

const stamp = (ms: number): string => formatStamp(new Date(ms).toISOString());

/** PAN-7684: what keeps a sleeping project checked; null when nothing does, or it is awake. */
export function stillRunsWords(sleep: ProjectFreshness['sleep']): string | null {
  if (!sleep || sleep.stillRuns.length === 0) return null;
  // A newer server can know a reason that this page does not.
  return REASON_WORDS[sleep.stillRuns[0]!] ?? 'something runs in it';
}

/** When a project was last checked, in one sentence, for a list. `asleep`: a person has it asleep. Null when nothing is known. */
export function checkedLine(project: ProjectFreshness | undefined, asleep: boolean, nowMs: number): FreshnessPart | null {
  const facts = Object.values(project?.facts ?? {});
  const times = facts.map((fact) => fact.at);
  const last = facts.length === 0 ? null : times.includes(null) ? 'never checked' : `checked ${agoWords(nowMs - Math.min(...times as number[]))}`;
  if (asleep) {
    // The answer about a project that was put to sleep a moment ago comes a little later.
    if (!project?.sleep) return { text: 'asleep', failed: false };
    const runs = stillRunsWords(project.sleep);
    if (runs) return { text: `asleep, still checked: ${runs}`, failed: false };
    return { text: `not while asleep${last ? `, ${last === 'never checked' ? last : `last ${last}`}` : ''}`, failed: false };
  }
  if (!last) return null;
  const failed = facts.some((fact) => fact.failure !== null);
  return { text: failed ? `could not be checked${last === 'never checked' ? '' : `, last ${last}`}` : last, failed };
}

/** The exact times, the repositories, why a read failed, and the plan. */
export function freshnessTooltip({ facts: { issues, pullRequests, main }, repositories, plan, sleep }: ProjectFreshness): string {
  const line = (name: string, { at, failure }: CheckedFact, changedAt: number | null = null) => [
    `${name}: ${at === null ? 'never checked' : `last checked ${stamp(at)}`}`,
    ...(changedAt === null ? [] : [`newest commit ${stamp(changedAt)}`]),
    ...(failure ? [`could not be checked: ${failure.reason}`] : []),
  ].join(', ');
  return [
    ...(issues ? [line('Issues', issues)] : []),
    ...(pullRequests ? [line('Pull requests', pullRequests)] : []),
    ...(pullRequests?.ownOnly?.length ? ['Your own: opened by you, on a branch here, watched, or linked.'] : []),
    ...(main ? [line(main.branch, main, main.changedAt)] : []),
    ...(repositories.length > 0 ? [`${repositories.length === 1 ? 'Repository' : 'Repositories'}: ${repositories.join(', ')}`] : []),
    ...(sleep ? [sleepSentence(sleep)] : plan ? [planSentence(plan)] : []),
  ].join('\n');
}
