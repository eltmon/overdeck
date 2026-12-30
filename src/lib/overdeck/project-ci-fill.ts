import type {
  ProjectCiHeadObservedEvent,
  ProjectCiSuite,
} from '@overdeck/contracts';
import { appendDomainEventAsync } from '../activity-logger.js';
import { askMainCiTogether, PROJECTS_PER_QUESTION, type MainCi } from '../ci/main-ci-together.js';
import { MAIN_RUNS_STANDING_MS, resolveCiHead } from '../ci/main-runs.js';
import {
  ciWorkflowMissingAt,
  isFailedSuite,
  isFinishedSuite,
  projectCiGhApi,
  workflowsMark,
  type ProjectCiGhApi,
} from '../ci/project-ci-github.js';
import { gitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from '../github-quota/pause-gate.js';
import { outsideGitHubEvent } from '../github-quota/event.js';
import { askOnceMore, limitRefusedUntil } from '../github-quota/second-try.js';
import type { KeptAnswers } from '../kept-answers.js';
import { asOwnWork, asWaitedFor, isDeliberate, NetworkPausedError } from '../network/network-call.js';
import { listProjectsSync, type ProjectConfig } from '../projects.js';
import { withoutResting } from '../projects/resting.js';
import { projectStaysLocal } from '../projects/stays-local.js';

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
  /** PAN-7437: settled observations survive a restart, under what the local state said of the branch. */
  kept?: Pick<KeptAnswers<unknown>, 'get' | 'set' | 'delete'>;
  /** How often a red one was asked about as one that somebody waits for. */
  redPasses: number;
  /** Red ones that the question for several did not answer. */
  alone: Set<string>;
}

/** Who waits for the CI of a project that is not confirmed since the start: an open page, or whoever sees its last known red. */
type WaitsFor = (projectKey: string) => 'page' | 'red' | null;
/**
 * With hundreds of projects many are red after a night. So many questions about red ones pass a full limit in a start;
 * the others take a place when one is free (PAN-7623).
 */
export const RED_PASSES = 3;

interface KeptFill { observation: HeadObservation }

interface Filled {
  /** The commit and the checks of the branch, as the local state named them. '' without a local state. */
  mark: string;
  /** The CI record that others keep, as it was when somebody last had one. */
  record: string | null;
  /** A suite had not finished, the fill failed, or events told it: the next look fills again. */
  open: boolean;
  /** Events told it. An event can be missing, so the next fill under the same mark reads GitHub (PAN-7576). */
  told?: boolean;
}

/** The CI head that the red-main patrol has just read at this commit of the branch, or null. */
type ReadCiHead = (projectKey: string, sha: string) => string | null;
/** All suites of a commit of the default branch when events told them and the pulse agrees, or null. */
type SuitesFromEvents = (repo: string, branch: string, sha: string, checks: Branch['checks']) => ReadonlyArray<{ id: string; status: string; conclusion: string | null; htmlUrl: string | null; updatedAt: string }> | null;
type KnownCi = (projectKey: string) => Pick<HeadObservation, 'repo' | 'branch' | 'headSha' | 'suites'> | null;
type Branch = NonNullable<ReturnType<GitHubLocalState['defaultBranch']>>['value'];

const DAY_MS = 24 * 60 * 60_000;
const branchOf = (project: Project): string => project.config.workspace?.default_branch ?? 'main';
const keptKey = (project: Project): string => `head:${project.key}`;
const markOf = ({ sha, checks }: Branch): string => JSON.stringify([sha, checks]);
/** A red is good for one UTC day: a rerun that passes does not show while another check keeps the commit red. */
const redMarkOf = ({ sha, checks }: Branch): string => JSON.stringify([sha, checks, Math.floor(Date.now() / DAY_MS)]);
const recordOf = (project: Project, knownCi: KnownCi | undefined): string | null => {
  const record = knownCi?.(project.key);
  return record ? projectionFingerprint(record) : null;
};

/**
 * The mark under which an observation may come back after a restart, or null.
 * Only one of the very commit that the local state names, and only while the
 * local state says the same about it (PAN-7437).
 */
function keepMark({ headSha, suites }: HeadObservation, branch: Branch): string | null {
  const all = Object.values(suites);
  if (headSha !== branch.sha || branch.checks === 'pending' || !all.every(isFinishedSuite)) return null;
  if (all.length === 0) return markOf(branch);
  if (all.some(isFailedSuite)) return branch.checks === 'failure' ? redMarkOf(branch) : null;
  return branch.checks === 'success' ? markOf(branch) : null;
}

function keptObservation(project: Project, branch: Branch, kept: ProjectCiFillState['kept']): HeadObservation | null {
  const entry = kept?.get(keptKey(project), markOf(branch)) ?? kept?.get(keptKey(project), redMarkOf(branch));
  const observation = (entry?.value as KeptFill | undefined)?.observation;
  // The project may have moved to another repository or default branch meanwhile.
  return observation?.repo === project.config.github_repo && observation?.branch === branchOf(project) ? observation : null;
}

type Look =
  /** `isUnnamed`: the local state does not know the branch yet. */
  | { do: 'nothing'; isUnnamed?: true }
  /** The record is gone since the start, and what was kept is still true. */
  | { do: 'restore'; observation: HeadObservation; mark: string }
  /** `branch` is null without a local state. */
  | { do: 'fill'; branch: Branch | null; mark: string; record: string | null };

/**
 * Whether anything about the project's CI moved since its last fill. Without a
 * local GitHub state nobody can tell, so it is filled. While the local state
 * does not know the branch, nothing is asked: a pulse is.
 */
function lookAt(project: Project, state: ProjectCiFillState, knownCi: KnownCi | undefined): Look {
  const repo = project.config.github_repo!;
  const local = gitHubLocalState();
  if (!local) return { do: 'fill', branch: null, mark: '', record: null };
  const branch = local.defaultBranch(repo)?.value;
  if (!branch) {
    void local.refresh({ repository: repo });
    return { do: 'nothing', isUnnamed: true };
  }
  const mark = markOf(branch);
  const record = recordOf(project, knownCi);
  const fill: Look = { do: 'fill', branch, mark, record };
  const last = state.filled.get(project.key);
  if (!last) {
    const observation = keptObservation(project, branch, state.kept);
    if (!observation) return fill;
    if (record === null) return { do: 'restore', observation, mark };
    // A webhook was faster than this look.
    const fingerprint = projectionFingerprint(observation);
    if (record !== fingerprint) return fill;
    state.filled.set(project.key, { mark, record, open: false });
    state.fingerprints.set(project.key, fingerprint);
    return { do: 'nothing' };
  }
  if (last.open || last.mark !== mark) return fill;
  // No record says nothing: it is empty after a start until somebody writes it.
  if (record === null || record === last.record) return { do: 'nothing' };
  if (record !== state.fingerprints.get(project.key)) return fill;
  last.record = record;
  return { do: 'nothing' };
}

export function createProjectCiFillState(kept?: ProjectCiFillState['kept']): ProjectCiFillState {
  return { fingerprints: new Map(), filled: new Map(), redPasses: 0, alone: new Set(), ...(kept ? { kept } : {}) };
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
 *
 * A projection that was replaced while it was read must not be published. The
 * caller's `moved` tells that from the local state (PAN-7437). Without a local
 * state there is no `moved`, and the CI head is looked up a second time. */
export async function fillProjectCiObservation(
  project: Project,
  deps: {
    ghApi?: ProjectCiGhApi;
    now?: () => string;
    /** The `workflowsMark` of the local state, so that a missing workflow is asked about once. */
    workflows?: string;
    /** The CI head, when somebody has just read it. */
    ciHead?: string;
    /** Whether anything about the branch's CI changed since the read began. */
    moved?: () => boolean;
    /** Why there is no observation. */
    onError?: (error: unknown) => void;
  } = {},
): Promise<HeadObservation | null> {
  const repo = project.config.github_repo;
  if (!repo) return null;
  const branch = branchOf(project);
  const ghApi = deps.ghApi ?? projectCiGhApi;

  try {
    const headSha = deps.ciHead ?? await resolveCiHead(repo, branch, ghApi, deps.workflows, deps.moved ? { standingMs: MAIN_RUNS_STANDING_MS } : {});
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

    if (deps.moved ? deps.moved() : await resolveCiHead(repo, branch, ghApi, undefined, { live: true }) !== headSha) return null;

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
  } catch (error) {
    deps.onError?.(error);
    return null;
  }
}

const asItIs = <T>(read: () => T): T => read();

const hasNoCiWorkflow = (project: Project, branch: Branch | null): boolean =>
  branch?.workflows !== undefined && ciWorkflowMissingAt(project.config.github_repo!, workflowsMark(branch));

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
    ciHead?: ReadCiHead;
    suitesFromEvents?: SuitesFromEvents;
    /** Whether GitHub may be asked about the project now (PAN-7681). If not, the next pass looks again. By default always. */
    mayAsk?: (projectKey: string) => boolean;
    /** Its question takes a place of the limit for looks and passes when none is left, for red ones `RED_PASSES` times. By default nobody waits. */
    waitsFor?: WaitsFor;
    askTogether?: typeof askMainCiTogether;
    /** Skipped, because the pulse has not named its main yet. */
    onUnnamed?: (project: Project) => void;
    /** GitHub was asked, and its answer is stored. Not for a read that failed or was refused, so that one stays allowed. */
    onStored?: (projectKey: string) => void;
    onError?: (projectKey: string, error: unknown) => void;
  } = {},
): Promise<number> {
  const append = deps.append ?? appendDomainEventAsync;
  // PAN-8021: a project that stays on this computer has no CI to read.
  const projects = (deps.projects ?? listProjectsSync()).filter(({ config }) => !projectStaysLocal(config));
  const state = deps.state ?? createProjectCiFillState();
  let appended = 0;
  /** What one question said about several red ones, and what was known of each when it was asked. */
  const together = new Map<string, MainCi & { mark: string; record: string | null }>();
  /** A question about red ones was not sent, so the others of this pass are not tried one by one. */
  let refusal: unknown = null;

  const asRed = <T>(read: () => Promise<T>): Promise<T> => {
    if (isDeliberate()) return read();
    state.redPasses += 1;
    return state.redPasses <= RED_PASSES ? asWaitedFor(read) : read();
  };
  const askRedOnes = async (from: Project): Promise<void> => {
    const group = projects.slice(projects.indexOf(from)).flatMap((project) => {
      if (!project.config.github_repo || deps.waitsFor?.(project.key) !== 'red' || state.alone.has(project.key) || together.has(project.key)) return [];
      const look = lookAt(project, state, deps.knownCi);
      return look.do === 'fill' ? [{ project, look }] : [];
    }).slice(0, PROJECTS_PER_QUESTION);
    const branches = group.map(({ project, look }) => ({ repository: project.config.github_repo!, branch: branchOf(project), hasNoCi: hasNoCiWorkflow(project, look.branch) }));
    try {
      const answers = await asRed(() => (deps.askTogether ?? askMainCiTogether)(branches));
      group.forEach(({ project: { key }, look: { mark, record } }, index) => {
        const answer = answers[index];
        if (answer) together.set(key, { ...answer, mark, record });
        else state.alone.add(key);
      });
    } catch (error) {
      if (error instanceof NetworkPausedError || error instanceof GitHubQuotaPausedError || error instanceof GitHubRateLimitedError) refusal = error;
      else for (const { project } of group) state.alone.add(project.key);
    }
  };

  for (const project of projects) {
    if (!project.config.github_repo) continue;
    const look = lookAt(project, state, deps.knownCi);
    if (look.do === 'nothing') {
      if (look.isUnnamed) deps.onUnnamed?.(project);
      continue;
    }
    if (look.do === 'restore') {
      // Its own `observedAt`, so whatever a webhook said since then wins in the reducer.
      if (!await append({ type: 'project.ci_head_observed', timestamp: deps.now?.() ?? new Date().toISOString(), payload: look.observation })) continue;
      const fingerprint = projectionFingerprint(look.observation);
      state.filled.set(project.key, { mark: look.mark, record: fingerprint, open: false });
      state.fingerprints.set(project.key, fingerprint);
      appended += 1;
      continue;
    }
    const { branch, mark, record } = look;
    // With a record, a webhook may know a newer CI head already, and this fill would overwrite it.
    // Without a CI workflow it is the head of the branch, and the pulse names that one when it names the workflows (PAN-7546).
    const hasNoCi = hasNoCiWorkflow(project, branch);
    const last = state.filled.get(project.key);
    // A record that this fill wrote itself says that no message came, so the pulse names the newest commit (PAN-7623).
    const headOfPulse = branch && hasNoCi && (record === null || record === state.fingerprints.get(project.key)) ? branch.sha : null;
    const ciHead = (branch && record === null ? deps.ciHead?.(project.key, branch.sha) : null) ?? headOfPulse;
    const told = branch && !(last?.told && last.mark === mark) && deps.suitesFromEvents?.(project.config.github_repo, branchOf(project), branch.sha, branch.checks);
    if (!told && deps.mayAsk?.(project.key) === false) continue;
    const waits = told ? null : deps.waitsFor?.(project.key) ?? null;
    if (waits === 'red' && refusal === null && !state.alone.has(project.key) && !together.has(project.key)) await askRedOnes(project);
    if (waits === 'red' && refusal !== null && !together.has(project.key)) {
      deps.onError?.(project.key, refusal);
      continue;
    }
    const answer = together.get(project.key);
    // It moved after the question: then it is read by itself.
    const said = answer?.mark === mark && answer.record === record ? answer : null;
    const hasMoved = () => {
      const now = gitHubLocalState()?.defaultBranch(project.config.github_repo!)?.value;
      return !now || markOf(now) !== mark || recordOf(project, deps.knownCi) !== record;
    };
    const readAs = waits === 'red' ? asRed : waits === 'page' && !isDeliberate() ? asWaitedFor : asItIs;
    const observation = told ? {
      projectKey: project.key, repo: project.config.github_repo, branch: branchOf(project), headSha: branch.sha, observedAt: deps.now?.() ?? new Date().toISOString(),
      suites: Object.fromEntries(told.map(({ id, status, conclusion, htmlUrl, updatedAt }) => [id, { status, conclusion, ...(htmlUrl ? { htmlUrl } : {}), observedAt: updatedAt }])),
    } satisfies HeadObservation : said ? {
      projectKey: project.key, repo: project.config.github_repo, branch: branchOf(project), headSha: said.headSha, suites: said.suites, observedAt: deps.now?.() ?? new Date().toISOString(),
    } satisfies HeadObservation : await readAs(() => fillProjectCiObservation(project, {
      ghApi: deps.ghApi,
      now: deps.now,
      onError: (error) => {
        if (waits === 'red' && limitRefusedUntil(error) !== null) refusal = error;
        deps.onError?.(project.key, error);
      },
      ...(ciHead ? { ciHead } : {}),
      ...(branch ? { workflows: workflowsMark(branch), moved: hasMoved } : {}),
    }));
    const fingerprint = observation && projectionFingerprint(observation);
    const stored = observation !== null && (state.fingerprints.get(project.key) === fingerprint
      || await append({ type: 'project.ci_head_observed', timestamp: observation.observedAt, payload: observation }));
    state.filled.set(project.key, { mark, record, told: Boolean(told), open: !stored || Boolean(told) || !Object.values(observation!.suites).every(isFinishedSuite) });
    if (stored && !told) deps.onStored?.(project.key);
    const keepAs = stored && branch && !told ? keepMark(observation, branch) : null;
    if (keepAs !== null) state.kept?.set(keptKey(project), keepAs, { observation: observation! } satisfies KeptFill);
    // An older answer must not come back for the same commit.
    else state.kept?.delete(keptKey(project));
    if (stored && state.fingerprints.get(project.key) !== fingerprint) {
      state.fingerprints.set(project.key, fingerprint!);
      appended += 1;
    }
  }

  return appended;
}

export interface ProjectCiRefill {
  /** Fills one project now, or right after the pass that runs. */
  fillSoon: (projectKey: string) => void;
  /** The project was gathered for the first time. Before the first pass this does nothing: that pass takes it along. */
  noteGathered: (projectKey: string) => void;
  stop: () => void;
}

export function startProjectCiRefill(
  intervalMs: number,
  deps: {
    fill?: (projects?: Project[]) => Promise<number>;
    ghApi?: ProjectCiGhApi;
    projects?: () => Project[];
    knownCi?: KnownCi;
    ciHead?: ReadCiHead;
    suitesFromEvents?: SuitesFromEvents;
    mayAsk?: (projectKey: string) => boolean;
    waitsFor?: WaitsFor;
    askTogether?: typeof askMainCiTogether;
    onStored?: (projectKey: string) => void;
    kept?: ProjectCiFillState['kept'];
    warn?: (message: string) => void;
    setIntervalFn?: typeof setInterval;
    /**
     * PAN-4264: delay the first fill (the dashboard passes 2 minutes so the
     * refill does not add to the boot burst of GitHub calls). Default: run now.
     */
    initialDelayMs?: number;
  } = {},
): ProjectCiRefill {
  const state = createProjectCiFillState(deps.kept);
  const listProjects = () => withoutResting((deps.projects ?? listProjectsSync)()); // PAN-7684
  /** Those that the limit for looks refused. They are filled once more at the time that it named (PAN-7668). */
  const refused = new Set<string>();
  const soon = new Set<string>();
  /**
   * Skipped by a pass. When the pulse names their main, those that somebody waits for are filled, all of one answer
   * together. The next pass would come 15 minutes later (PAN-7800).
   */
  const unnamed = new Map<string, Project>();
  /** Not in `soon`: whoever fills that one, such as a person who opens a project, fills all of it in their lane. */
  const named = new Set<string>();
  let stopListening: (() => void) | undefined;
  const forgetUnnamed = (): void => {
    unnamed.clear();
    stopListening?.();
    stopListening = undefined;
  };
  const fillNamed = (): void => {
    const local = gitHubLocalState();
    for (const { key, config } of unnamed.values()) {
      if (!local?.defaultBranch(config.github_repo!)) continue;
      unnamed.delete(key);
      if (deps.waitsFor?.(key)) named.add(key);
    }
    if (unnamed.size === 0) forgetUnnamed();
    // The change may come from what a person asked for, or from the work of a ticket. This is neither.
    if (named.size > 0) outsideGitHubEvent(() => asOwnWork(() => fillKeys(named)));
  };
  const onUnnamed = (project: Project): void => {
    unnamed.set(project.key, project);
    stopListening ??= gitHubLocalState()?.onChange(fillNamed);
  };
  const onError = (projectKey: string, error: unknown): void => {
    const untilThere = !state.fingerprints.has(projectKey) && !deps.knownCi?.(projectKey);
    if (askOnceMore('the CI of main', error, () => fillThese(refused), { untilThere }) !== null) refused.add(projectKey);
  };
  const fill = deps.fill ?? ((projects = listProjects()) => fillAllProjectCi({ state, projects, onError, onUnnamed, ...(deps.ghApi ? { ghApi: deps.ghApi } : {}), ...(deps.knownCi ? { knownCi: deps.knownCi } : {}), ...(deps.ciHead ? { ciHead: deps.ciHead } : {}), ...(deps.suitesFromEvents ? { suitesFromEvents: deps.suitesFromEvents } : {}), ...(deps.mayAsk ? { mayAsk: deps.mayAsk } : {}), ...(deps.waitsFor ? { waitsFor: deps.waitsFor } : {}), ...(deps.askTogether ? { askTogether: deps.askTogether } : {}), ...(deps.onStored ? { onStored: deps.onStored } : {}) }));
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  let running: Promise<void> | null = null;
  let hadFirstPass = false;

  const run = (projects?: Project[]): Promise<void> => {
    hadFirstPass = true;
    running ??= fill(projects)
      .then(() => undefined)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        warn(`[overdeck] Project CI fill failed: ${message}`);
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  /** A pass that runs would swallow them. Several may wait for it, so each looks again. */
  async function fillThese(keys: Set<string>): Promise<void> {
    while (running) await running;
    if (keys.size === 0) return;
    const projects = listProjects().filter(({ key }) => keys.has(key));
    keys.clear();
    await run(projects);
  }

  let first: ReturnType<typeof setTimeout> | undefined;
  if (deps.initialDelayMs && deps.initialDelayMs > 0) {
    first = setTimeout(() => void run(), deps.initialDelayMs);
    first.unref?.();
  } else {
    void run();
  }
  const timer = (deps.setIntervalFn ?? setInterval)(() => void run(), intervalMs);
  timer.unref();
  const fillKeys = (keys: Set<string>): void => {
    fillThese(keys).catch((error: unknown) => { warn(`[overdeck] Project CI fill failed: ${error instanceof Error ? error.message : String(error)}`); });
  };
  const fillSoon = (projectKey: string): void => {
    soon.add(projectKey);
    fillKeys(soon);
  };
  return {
    fillSoon,
    noteGathered: (projectKey) => { if (hadFirstPass) fillSoon(projectKey); },
    stop() {
      forgetUnnamed();
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
