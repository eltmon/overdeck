/**
 * PAN-7442: the first gathers after a start follow the first pulse.
 *
 * The pulse says in one request which repositories changed while Overdeck was
 * down, so a gather before it would only fail as "not known yet". Local rows
 * wait for nothing: the list of live agents loads at once (PAN-7251). Then the
 * projects that a page shows and those with live agents are gathered together, and
 * of the others those that need it (PAN-7681) one at a time, each when the queue is
 * idle, so an event never waits behind all of them. Before each the best rank of
 * those left is taken, because a page may have opened one meanwhile (PAN-7682). The
 * rest gets its turn from the rotation when it is due; nothing here waits for room.
 *
 * A project whose repository the pulse did not confirm yet is gathered too, and
 * shows "could not be checked". It is gathered once more when its repository is
 * confirmed, instead of at the next convergence, minutes later.
 *
 * A project that rests is not gathered (PAN-7684).
 */
import type { GitHubLocalState } from '../../../lib/github-state/local-state.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { repositoryNamesOf } from '../../../lib/projects/issues-repo.js';
import { withoutResting } from '../../../lib/projects/resting.js';
import { liveProjectsFirst } from './resource-first-list.js';
import { bestFirst, type DetailsRank } from './room-for-rest.js';

/** How long the gathers wait for the first pulse. */
export const FIRST_PULSE_WAIT_MS = 10_000;

export interface ResourceWarmUpDeps {
  /** Lists the issues with live agents; resolves with the paths of their projects. */
  loadFirstList: () => Promise<ReadonlySet<string>>;
  listProjects: () => Array<{ key: string; config: ProjectConfig }>;
  /** Null in a process without the GitHub state: a peer, or with `github_reader.mode: off`. */
  localState: () => Pick<GitHubLocalState, 'refresh' | 'openPullRequests' | 'ownPullRequests' | 'onChange'> | null;
  /** Looks at the projects, and resolves with the rank of each as it is now. Never rejects. */
  rankOf: () => Promise<(project: ProjectConfig) => DetailsRank>;
  /** Whether a project without a live agent is gathered now. Asked right before its turn, because the answer changes in the first seconds. */
  isWanted: (project: ProjectConfig) => Promise<boolean>;
  enqueue: (projects: ProjectConfig[], reason: string) => void;
  whenIdle: () => Promise<void>;
  lastError: () => string | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function startResourceWarmUp(deps: ResourceWarmUpDeps): { done: Promise<void>; stop: () => void } {
  let stopped = false;
  let stopWaiting = (): void => undefined;
  let stopListening = (): void => undefined;
  /** Projects that were gathered before their repository was confirmed, by repository in lower case. */
  const unconfirmed = new Map<string, ProjectConfig[]>();

  /** Resolves when the first pulse was applied or could not be made, or after a while. */
  const firstPulse = async (): Promise<void> => {
    const state = deps.localState();
    if (!state) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FIRST_PULSE_WAIT_MS);
      timer.unref?.();
      stopWaiting = () => { clearTimeout(timer); resolve(); };
      state.refresh().then(stopWaiting, stopWaiting);
    });
  };

  const isConfirmed = (repository: string): boolean => {
    const state = deps.localState();
    return state === null || openOrOwn(state, repository) !== null;
  };

  const gather = (projects: ProjectConfig[]): Promise<void> => {
    for (const project of projects) {
      for (const repository of repositoryNamesOf(project).map((name) => name.toLowerCase())) {
        if (!isConfirmed(repository)) unconfirmed.set(repository, [...unconfirmed.get(repository) ?? [], project]);
      }
    }
    deps.enqueue(projects, 'boot-warm');
    return deps.whenIdle();
  };

  const onChange = (repositories: readonly string[]): void => {
    for (const name of repositories) {
      const repository = name.toLowerCase();
      const projects = unconfirmed.get(repository);
      if (!projects || !isConfirmed(repository)) continue;
      unconfirmed.delete(repository);
      deps.enqueue(projects, 'boot-warm');
    }
  };

  const run = async (): Promise<void> => {
    const startedAt = Date.now();
    const pulse = firstPulse();
    const live = await deps.loadFirstList().catch((error: unknown) => {
      console.warn('[overdeck] First issue list failed:', messageOf(error));
      return new Set<string>();
    });
    console.log(`[boot-timing] first issue list (${live.size} projects with live agents) at +${Math.round(performance.now())}ms (since process start)`);
    await pulse;
    if (stopped) return;

    stopListening = deps.localState()?.onChange(onChange) ?? stopListening;
    const projects = liveProjectsFirst(withoutResting(deps.listProjects()).map(({ config }) => config), live);
    const rankAtFirst = await deps.rankOf();
    if (stopped) return;
    const first = bestFirst(projects.filter((project) => live.has(project.path) || rankAtFirst(project) === 'open'), rankAtFirst);
    if (first.length > 0) await gather(first);
    let left = 0;
    let waiting = projects.filter((project) => !first.includes(project));
    while (waiting.length > 0) {
      const [project] = bestFirst(waiting, await deps.rankOf()) as [ProjectConfig];
      waiting = waiting.filter((other) => other !== project);
      const isWanted = await deps.isWanted(project);
      if (stopped) return;
      if (isWanted) await gather([project]);
      else left += 1;
    }
    if (stopped) return;
    if (unconfirmed.size === 0) stopListening();
    const failure = deps.lastError();
    const rest = left === 0 ? '' : `; ${left} of ${projects.length} projects were left to their turn`;
    if (failure) console.warn(`[overdeck] Boot cache warm completed with errors${rest}:`, failure);
    else console.log(`[overdeck] Boot cache warm complete in ${Math.round((Date.now() - startedAt) / 1000)}s${rest}`);
  };

  return {
    done: run(),
    stop: () => {
      stopped = true;
      stopWaiting();
      stopListening();
    },
  };
}
