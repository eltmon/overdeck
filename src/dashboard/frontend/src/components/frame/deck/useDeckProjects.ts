/**
 * useDeckProjects — the Command Deck's project list merged with live session
 * trees (PAN-5293 §6.1, moved from CommandDeck/index.tsx).
 *
 * One query key, `['command-deck-projects']`, shared with every other reader
 * (F-D5). The session-tree bulk query is `sessionTreesQueryKey(projects)`;
 * `useSessionTreeSubscription` patches that entry with live deltas.
 */

import { useEffect, useMemo, useRef } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProjectSessionTree, SessionNode } from '@overdeck/contracts';
import { fetchProjects, type ProjectData } from '../../CommandDeck/projectsData';
import { usePageStatusPolling } from '../../../lib/pageStatusPush';
import { startVisiblePoll } from '../../../lib/visiblePoll';
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types';

export async function fetchAllSessionTrees(projectKeys: string[]): Promise<ProjectSessionTree[]> {
  if (projectKeys.length === 0) return [];
  const res = await fetch(`/api/session-trees?projects=${encodeURIComponent(projectKeys.join(','))}`);
  if (!res.ok) throw new Error('Failed to fetch session trees');
  const data = await res.json() as { trees: ProjectSessionTree[] };
  return data.trees;
}

/** Key of the session-tree bulk query, one per project-name set. */
export const sessionTreesQueryKey = (projectNamesKey: string) => ['session-trees', projectNamesKey] as const;

/** Comma-joined project names: the session-tree query's identity. */
export const projectNamesKeyOf = (projects: readonly ProjectData[]) => projects.map(p => p.name).join(',');

const EMPTY_TREES: ProjectSessionTree[] = [];

export interface DeckProjects {
  projects: ProjectData[];
  projectsWithSessions: ProjectData[];
  sessionTreeMap: Record<string, ProjectSessionTree>;
  isLoading: boolean;
  isFetched: boolean;
  /**
   * PAN-6397 FR-15: true once the session trees have answered (or there are no
   * projects to ask about, or the request failed), and no project's first tree
   * is still outstanding (PAN-7164). Until then features carry
   * no sessions, so Home must not call any of them stalled or agentless.
   */
  sessionTreesLoaded: boolean;
}

/** The sidebar's durations move on this often. */
const DURATION_TICK_MS = 30_000;

/**
 * The trees with the durations of `now`. The server gives a duration as of its read, and announces no change for it
 * (PAN-7355). An ended session keeps the one it has, and so does a session whose duration is not known (0 or null).
 */
export function withCurrentDurations(trees: ProjectSessionTree[], now: number): ProjectSessionTree[] {
  return trees.map((tree) => ({
    ...tree,
    features: tree.features.map((feature) => ({
      ...feature,
      sessions: feature.sessions.map((session) => {
        const seconds = Math.floor((now - Date.parse(session.startedAt)) / 1000);
        return session.duration && !session.endedAt && seconds > session.duration ? { ...session, duration: seconds } : session;
      }),
    })),
  }));
}

/**
 * `poll: false` reads the shared entries without a refresh interval of its own:
 * the sidebar's observer already refreshes them on every page (PAN-6396).
 */
export function useDeckProjects({ poll = true }: { poll?: boolean } = {}): DeckProjects {
  const queryClient = useQueryClient();
  const projectPolling = usePageStatusPolling('deckProjects', 30_000);
  const treePolling = usePageStatusPolling('sessionTrees', 30_000);
  const { data: projects = [], isLoading, isFetched } = useQuery({
    queryKey: ['command-deck-projects'],
    queryFn: fetchProjects,
    // PAN-7251: after a server start the projects are scanned one by one, so ask more often until all were.
    ...projectPolling,
    refetchInterval: poll ? (query) => (query.state.data?.some((project) => project.scan === 'waiting') ? 5_000 : projectPolling.refetchInterval) : false,
  });

  // ── Session Tree (PAN-821) ───────────────────────────────────────────────────
  // Fetch all session trees in a single request to avoid N+1 HTTP waterfall
  const projectNamesKey = useMemo(() => projectNamesKeyOf(projects), [projects]);
  // keepPreviousData: a project-set change keeps the last sessions until the
  // new set answers, so rows do not drop their agents meanwhile (PAN-6397).
  const { data: sessionTreeData, isError: sessionTreesError } = useQuery({
    queryKey: sessionTreesQueryKey(projectNamesKey),
    queryFn: () => fetchAllSessionTrees(projects.map(p => p.name)),
    enabled: projects.length > 0,
    ...treePolling,
    refetchInterval: poll ? treePolling.refetchInterval : false,
    placeholderData: keepPreviousData,
  });
  // Not beside a poll: each write to the cache starts its interval again, so the poll would never run.
  const countsOn = poll && treePolling.refetchInterval === false;
  useEffect(() => {
    if (!countsOn) return;
    return startVisiblePoll(() => {
      const queryKey = sessionTreesQueryKey(projectNamesKey);
      const held = queryClient.getQueryState<ProjectSessionTree[]>(queryKey);
      if (held?.data) queryClient.setQueryData(queryKey, withCurrentDurations(held.data, Date.now()), { updatedAt: held.dataUpdatedAt });
    }, DURATION_TICK_MS);
  }, [countsOn, projectNamesKey, queryClient]);
  const sessionTrees = sessionTreeData ?? EMPTY_TREES;
  // PAN-7164: a tree marked stale with no date has not been read yet, so its features' missing sessions say nothing.
  const sessionTreesRead = sessionTreeData !== undefined && !sessionTreeData.some((tree) => tree.stale?.since === null);
  const sessionTreesLoaded = isFetched && (projects.length === 0 || sessionTreesRead || sessionTreesError);

  const sessionTreeDataRef = useRef<Record<string, ProjectSessionTree>>({});
  const sessionTreeMap = useMemo(() => {
    const map: Record<string, ProjectSessionTree> = {};
    let changed = false;
    for (const tree of sessionTrees) {
      map[tree.projectKey] = tree;
      if (sessionTreeDataRef.current[tree.projectKey] !== tree) changed = true;
    }
    if (!changed && Object.keys(map).length === Object.keys(sessionTreeDataRef.current).length) {
      return sessionTreeDataRef.current;
    }
    sessionTreeDataRef.current = map;
    return map;
  }, [sessionTrees]);

  // Merge session trees into project features, preserving object identity
  // for features whose sessions haven't changed (avoids O(total features)
  // re-renders per delta — only features in the affected project re-render).
  // Fetched features carry no sessions, so a merge from `project` alone would
  // copy every feature on every tree change; reuse the previous merge of the
  // same project data instead (PAN-5293 deck-data-hooks.ac2).
  const previousMergeRef = useRef(new Map<string, { project: ProjectData; merged: ProjectData }>());
  const projectsWithSessions = useMemo(() => {
    const previous = previousMergeRef.current;
    const next = new Map<string, { project: ProjectData; merged: ProjectData }>();
    const result = projects.map(project => {
      const tree = sessionTreeMap[project.name];
      if (!tree) return project;
      const prior = previous.get(project.name);
      const priorFeatures = prior?.project === project ? prior.merged.features : null;

      const featureSessions = new Map<string, readonly SessionNode[]>();
      for (const feature of tree.features) {
        featureSessions.set(feature.issueId.toLowerCase(), feature.sessions);
      }

      let featuresChanged = false;
      const nextFeatures = project.features.map((feature: ProjectFeature, index) => {
        const sessions = featureSessions.get(feature.issueId.toLowerCase()) ?? feature.sessions;
        const priorFeature = priorFeatures?.[index];
        if (priorFeature && priorFeature.sessions === sessions) {
          if (priorFeature !== feature) featuresChanged = true;
          return priorFeature;
        }
        if (sessions === feature.sessions) return feature;
        featuresChanged = true;
        return { ...feature, sessions };
      });
      const merged = !featuresChanged
        ? project
        : prior?.project === project && nextFeatures.every((f, index) => f === prior.merged.features[index])
          ? prior.merged
          : { ...project, features: nextFeatures };
      next.set(project.name, { project, merged });
      return merged;
    });
    previousMergeRef.current = next;
    return result;
  }, [previousMergeRef, projects, sessionTreeMap]);

  return { projects, projectsWithSessions, sessionTreeMap, isLoading, isFetched, sessionTreesLoaded };
}
