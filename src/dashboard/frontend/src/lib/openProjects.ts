/**
 * PAN-7679: which projects this page names, and which of them a person uses.
 *
 * A surface that shows a project, an issue or a conversation adds a claim while it is mounted (a conversation: while
 * its panel is on screen). `ProjectOpenSync` turns the claims into registry keys and gives them to the reporter, which
 * tells the server at once when the set or the visibility changes, and again every 40 s while it names something.
 *
 * Used means input: a pointer press, a key or the wheel, at most 5 s before the project opened or while it is open.
 * Selecting, restoring and loading alone are not a use.
 */
import { useEffect } from 'react';
import { projectDeckKey } from '@overdeck/contracts';
import { create } from 'zustand';

import { resolveEffectiveProjectKey, type RegisteredProjectLite } from '../components/CommandDeck/projectsData';
import { TAB_ID } from './uiCommands/leaderTab';

export interface ClaimedConv {
  projectKey?: string | null;
  cwd?: string | null;
  gitOrigin?: string | null;
  origin?: string | null;
}

export type OpenClaim = { deck: string } | { project: string } | { issue: string } | { conversation: ClaimedConv };

/** The body of `POST /api/registered-projects/personal/open`. */
export interface OpenBody {
  page: string;
  seq: number;
  projects: string[];
  used: string[];
}

export const OPEN_RENEW_MS = 40_000;
const INPUT_BEFORE_OPEN_MS = 5_000;
const MAX_OPEN_PROJECTS = 20;

export const useOpenClaims = create<{ claims: readonly OpenClaim[] }>(() => ({ claims: [] }));

/** For effects. The result removes the claim. */
export function addOpenClaim(claim: OpenClaim): () => void {
  const own = { ...claim };
  useOpenClaims.setState(({ claims }) => ({ claims: [...claims, own] }));
  return () => useOpenClaims.setState(({ claims }) => ({ claims: claims.filter((other) => other !== own) }));
}

/** For components: claims while mounted. Compares by value, not by identity. */
export function useOpenClaim(claim: OpenClaim | null): void {
  const value = claim && JSON.stringify(claim);
  useEffect(() => (value ? addOpenClaim(JSON.parse(value) as OpenClaim) : undefined), [value]);
}

/** A workspace's project, or its issue when the row names no project. */
export function workspaceClaim(workspace: { projectId?: string | null; issueId?: string | null }): OpenClaim | null {
  if (workspace.projectId) return { project: workspace.projectId };
  return workspace.issueId ? { issue: workspace.issueId } : null;
}

export function projectKeyOfIssue(projects: readonly RegisteredProjectLite[], issueId: string): string | undefined {
  const prefix = /^(.+)-\d+$/.exec(issueId.trim())?.[1]?.toUpperCase();
  if (!prefix) return undefined;
  const owner = projects.find((project) => project.issuePrefixes?.some((own) => own.toUpperCase() === prefix))
    ?? projects.find((project) => project.linearTeam?.toUpperCase() === prefix);
  return owner?.key;
}

function keyOfClaim(claim: OpenClaim, projects: readonly RegisteredProjectLite[]): string | null | undefined {
  if ('deck' in claim) return (projects.find((project) => projectDeckKey(project) === claim.deck) ?? projects.find((project) => project.key === claim.deck))?.key;
  if ('project' in claim) return claim.project;
  if ('issue' in claim) return projectKeyOfIssue(projects, claim.issue);
  return resolveEffectiveProjectKey(claim.conversation, projects);
}

/** The registry keys of the registered projects that the claims name: sorted, each once, at most 20. */
export function openProjectKeys(claims: readonly OpenClaim[], projects: readonly RegisteredProjectLite[]): string[] {
  const registered = new Set(projects.map((project) => project.key));
  const named = claims.map((claim) => keyOfClaim(claim, projects)).filter((key): key is string => !!key && registered.has(key));
  return [...new Set(named)].sort().slice(0, MAX_OPEN_PROJECTS);
}

/** Counts up for the life of the page, also when a second reporter takes over: the server ignores a lower number. */
let lastSeq = 0;
let lastInputAt = Number.NEGATIVE_INFINITY;

/** What opens next is not a person's act, for example `pan open` from an agent. */
export function forgetInput(): void {
  lastInputAt = Number.NEGATIVE_INFINITY;
}

/** Whether a person pressed, typed or scrolled at most 5 s before `nowMs`. */
export function hadRecentInput(nowMs: number): boolean {
  return nowMs - lastInputAt <= INPUT_BEFORE_OPEN_MS;
}

export interface OpenReporter {
  /** What the page names now. A hidden page names nothing. */
  update(projects: readonly string[], visible: boolean): void;
  /** A person pressed, typed or scrolled. */
  input(): void;
  /** No note from now on. */
  stop(): void;
}

export function createOpenReporter({ send, now }: { send(body: OpenBody): void; now(): number }): OpenReporter {
  let open: readonly string[] = [];
  /** Input since the last note. */
  let used = new Set<string>();
  /** Input since the project opened: the first one is told at once. */
  let usedSinceOpen = new Set<string>();
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const report = () => {
    clearTimeout(renewal);
    lastSeq += 1;
    send({ page: TAB_ID, seq: lastSeq, projects: [...open], used: [...used] });
    used = new Set();
    // `send` can have stopped the reporter.
    if (open.length > 0 && !stopped) renewal = setTimeout(report, OPEN_RENEW_MS);
  };

  return {
    update(projects, visible) {
      const next = visible ? projects : [];
      if (stopped || (next.length === open.length && next.every((key) => open.includes(key)))) return;
      const opened = next.filter((key) => !open.includes(key));
      const opening = hadRecentInput(now()) ? opened : [];
      used = new Set([...used].filter((key) => next.includes(key)).concat(opening));
      usedSinceOpen = new Set([...usedSinceOpen].filter((key) => next.includes(key)).concat(opening));
      open = next;
      report();
    },
    input() {
      lastInputAt = now();
      if (stopped) return;
      const first = open.some((key) => !usedSinceOpen.has(key));
      for (const key of open) {
        used.add(key);
        usedSinceOpen.add(key);
      }
      if (first) report();
    },
    stop() {
      stopped = true;
      clearTimeout(renewal);
    },
  };
}
