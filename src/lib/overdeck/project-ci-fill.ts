import type {
  ProjectCiHeadObservedEvent,
  ProjectCiSuite,
} from '@overdeck/contracts';
import { appendDomainEventAsync } from '../activity-logger.js';
import {
  projectCiGhApi,
  resolveCiHead,
  type ProjectCiGhApi,
} from '../ci/project-ci-github.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import type { KeptAnswers } from '../kept-answers.js';
import { listProjectsSync, type ProjectConfig } from '../projects.js';

type Project = { key: string; config: ProjectConfig };
type HeadObservation = ProjectCiHeadObservedEvent['payload'];

interface WorkflowRun {
  head_sha?: string;
  check_suite_id?: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  updated_at?: string;
}

interface ProjectCiFillState {
  fingerprints: Map<string, string>;
  /** PAN-7396: what each project's local state said before its last fill. */
  filled: Map<string, Filled>;
  /** PAN-7419: settled fills survive a restart, under what the local state said of the branch. */
  kept?: Pick<KeptAnswers<unknown>, 'get' | 'set' | 'delete'>;
}

interface KeptFill { record: string | null; fingerprint: string }

interface Filled {
  branch: string;
  /** The CI record that others keep, as it was at the last look. */
  record: string | null;
  /** A suite had not finished, or the fill failed: the next look fills again. */
  open: boolean;
}

type KnownCi = (projectKey: string) => Pick<HeadObservation, 'repo' | 'branch' | 'headSha' | 'suites'> | null;

/**
 * Whether anything about the project's CI moved since its last fill. Without a
 * local GitHub state nobody can tell, so it is filled. While the local state
 * does not know the branch, nothing is asked: a pulse is.
 */
function needsFill(project: Project, state: ProjectCiFillState, knownCi: KnownCi | undefined): Omit<Filled, 'open'> | false {
  const repo = project.config.github_repo!;
  const local = gitHubLocalState();
  if (!local) return { branch: '', record: null };
  const known = local.defaultBranch(repo);
  if (!known) {
    void local.refresh({ repository: repo });
    return false;
  }
  const record = knownCi?.(project.key) ?? null;
  const now = { branch: JSON.stringify(known.value), record: record && projectionFingerprint(record) };
  let last = state.filled.get(project.key);
  const saved = last ? null : state.kept?.get(`fill:${project.key}`, now.branch)?.value as KeptFill | undefined;
  if (saved) {
    state.filled.set(project.key, last = { branch: now.branch, record: saved.record, open: false });
    state.fingerprints.set(project.key, saved.fingerprint);
  }
  if (!last || last.open || last.branch !== now.branch) return now;
  const recordMoved = now.record !== last.record && now.record !== state.fingerprints.get(project.key);
  last.record = now.record;
  return recordMoved ? now : false;
}

export function createProjectCiFillState(kept?: ProjectCiFillState['kept']): ProjectCiFillState {
  return { fingerprints: new Map(), filled: new Map(), ...(kept ? { kept } : {}) };
}

function projectionFingerprint(observation: Pick<HeadObservation, 'repo' | 'branch' | 'headSha' | 'suites'>): string {
  const suites = Object.entries(observation.suites)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([suiteId, suite]) => [
      suiteId,
      suite.status,
      suite.conclusion,
      suite.htmlUrl ?? null,
    ]);
  return JSON.stringify([
    observation.repo,
    observation.branch,
    observation.headSha,
    suites,
  ]);
}

/** Fetch a complete Actions projection for the independently-resolved CI head
 * (PAN-4618: the newest push run of the CI workflow, not necessarily the
 * branch head — a bookkeeping push advances the branch but starts no run).
 * The second CI-head lookup prevents publishing a projection when a CI run
 * started meanwhile would make it stale. */
export async function fillProjectCiObservation(
  project: Project,
  deps: { ghApi?: ProjectCiGhApi; now?: () => string } = {},
): Promise<HeadObservation | null> {
  const repo = project.config.github_repo;
  if (!repo) return null;
  const branch = project.config.workspace?.default_branch ?? 'main';
  const ghApi = deps.ghApi ?? projectCiGhApi;

  try {
    const headSha = await resolveCiHead(repo, branch, ghApi);
    if (!headSha) return null;

    const runs: WorkflowRun[] = [];
    for (let page = 1; ; page += 1) {
      const response = await ghApi(
        `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}`
        + `&head_sha=${encodeURIComponent(headSha)}&per_page=100&page=${page}`,
      ) as { workflow_runs?: WorkflowRun[] };
      const pageRuns = response.workflow_runs ?? [];
      runs.push(...pageRuns);
      if (pageRuns.length < 100) break;
    }

    const verifiedHeadSha = await resolveCiHead(repo, branch, ghApi);
    if (verifiedHeadSha !== headSha) return null;

    const observedAt = deps.now?.() ?? new Date().toISOString();
    const suites: Record<string, ProjectCiSuite> = {};
    for (const run of runs) {
      if (run.head_sha !== headSha || run.check_suite_id == null) continue;
      const suiteId = String(run.check_suite_id);
      const suiteObservedAt = run.updated_at ?? observedAt;
      const existing = suites[suiteId];
      if (existing?.observedAt && existing.observedAt > suiteObservedAt) continue;
      suites[suiteId] = {
        status: run.status ?? 'queued',
        conclusion: run.conclusion ?? null,
        htmlUrl: run.html_url,
        observedAt: suiteObservedAt,
      };
    }

    return {
      projectKey: project.key,
      repo,
      branch,
      headSha,
      suites,
      observedAt,
    };
  } catch {
    return null;
  }
}

/** Fill every project through one complete, idempotent projection event. */
export async function fillAllProjectCi(
  deps: {
    ghApi?: ProjectCiGhApi;
    append?: typeof appendDomainEventAsync;
    projects?: Project[];
    state?: ProjectCiFillState;
    now?: () => string;
    /** The dashboard's own CI record, which webhooks and the state reader keep. */
    knownCi?: KnownCi;
  } = {},
): Promise<number> {
  const append = deps.append ?? appendDomainEventAsync;
  const projects = deps.projects ?? listProjectsSync();
  const state = deps.state ?? createProjectCiFillState();
  let appended = 0;

  for (const project of projects) {
    if (!project.config.github_repo) continue;
    const due = needsFill(project, state, deps.knownCi);
    if (!due) continue;
    const observation = await fillProjectCiObservation(project, {
      ghApi: deps.ghApi,
      now: deps.now,
    });
    const settled = observation !== null && Object.values(observation.suites).every((suite) => suite.status === 'completed');
    state.filled.set(project.key, { ...due, open: !settled });
    if (!observation) continue;

    const fingerprint = projectionFingerprint(observation);
    // A red or unfinished CI is read again after a start. The next look compares the record with the
    // fingerprint too, so the record as it was before this fill will do.
    const green = Object.values(observation.suites).every((suite) => suite.status === 'completed' && ['success', 'skipped', 'neutral'].includes(suite.conclusion ?? ''));
    const keep = (): void => {
      if (green && due.branch !== '') state.kept?.set(`fill:${project.key}`, due.branch, { record: due.record, fingerprint } satisfies KeptFill);
      else state.kept?.delete(`fill:${project.key}`);
    };
    if (state.fingerprints.get(project.key) === fingerprint) {
      keep();
      continue;
    }
    if (await append({
      type: 'project.ci_head_observed',
      timestamp: observation.observedAt,
      payload: observation,
    })) {
      state.fingerprints.set(project.key, fingerprint);
      keep();
      appended += 1;
    }
  }

  return appended;
}

export function startProjectCiRefill(
  intervalMs: number,
  deps: {
    fill?: () => Promise<number>;
    knownCi?: KnownCi;
    kept?: ProjectCiFillState['kept'];
    warn?: (message: string) => void;
    setIntervalFn?: typeof setInterval;
    /**
     * PAN-4264: delay the first fill (the dashboard passes 2 minutes so the
     * refill does not add to the boot burst of GitHub calls). Default: run now.
     */
    initialDelayMs?: number;
  } = {},
): ReturnType<typeof setInterval> {
  const state = createProjectCiFillState(deps.kept);
  const fill = deps.fill ?? (() => fillAllProjectCi({ state, ...(deps.knownCi ? { knownCi: deps.knownCi } : {}) }));
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  let running = false;

  const run = (): void => {
    if (running) return;
    running = true;
    void fill()
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        warn(`[overdeck] Project CI fill failed: ${message}`);
      })
      .finally(() => {
        running = false;
      });
  };

  if (deps.initialDelayMs && deps.initialDelayMs > 0) {
    setTimeout(run, deps.initialDelayMs).unref?.();
  } else {
    run();
  }
  const timer = (deps.setIntervalFn ?? setInterval)(run, intervalMs);
  timer.unref();
  return timer;
}
