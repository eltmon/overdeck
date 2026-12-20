/**
 * Builds the dashboard codebase timelapse of a project or a workspace
 * (PAN-6669 WI-8, PRD D2-D6, D9).
 *
 * A target is a registered project at its default branch, or a workspace
 * registry row's checkout at its HEAD. Every `get` runs one `git rev-parse`
 * to learn the current head; everything else comes from caches:
 *
 * - the git layer (events plus per-commit metadata and, for a workspace, the
 *   fork-point time), immutable for a head sha;
 * - the attribution layer (agent/model/harness/issue per commit, D8), rebuilt
 *   in the background once it is older than 10 minutes, because the session
 *   indexes of running agents change while HEAD stays put;
 * - the process-wide spend index (D9), caught up on every ready `get`, which
 *   reads only the cost-archive bytes appended since the last read.
 *
 * Both layers live in one in-memory LRU of at most 6 targets; nothing is
 * written to disk. A head with no layers starts (or joins) one single-flight
 * build off the request path, which moves through the phases git,
 * attribution, spend and assemble; `get` answers `building` until it ends. A
 * failed build is remembered for 30 s, after which the next `get` retries.
 *
 * git runs through async `execFile` with argument arrays only.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import { pack, type Attributes, type PackedTimelapseData, type TimelapseData, type Track } from '@overdeck/timelapse';
import { buildTimelapseData } from '@overdeck/timelapse/node';

import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { projectOf, type ProjectResolver } from '../../../lib/costs/usage-rollup-breakdowns.js';
import { resolveDefaultBranchForRepo } from '../../../lib/project-repos.js';
import { getProjectSync, type ProjectConfig } from '../../../lib/projects.js';
import { attributeCommits } from '../../../lib/timelapse/attribution.js';
import { readCommitMeta, type CommitMeta } from '../../../lib/timelapse/commit-meta.js';
import { forkMilestone, prTrack, spendTrack } from '../../../lib/timelapse/overlays.js';
import { getSpendIndex, type SpendIndex } from '../../../lib/timelapse/spend-index.js';
import { getWorkspaceById } from '../../../lib/workspaces/resolver.js';
import type { WorkspaceRow } from '../../../lib/workspaces/types.js';
import { buildProjectResolver } from './usage-spend.js';

const execFileAsync = promisify(execFile);

const LRU_TARGETS = 6;
const ATTRIBUTION_MAX_AGE_MS = 10 * 60 * 1000;
const FAILURE_MEMO_MS = 30 * 1000;

export type TimelapseTarget = { kind: 'project'; projectKey: string } | { kind: 'workspace'; workspaceId: string };

export type TimelapseBuildPhase = 'git' | 'attribution' | 'spend' | 'assemble';

export type TimelapseNotFound = 'unknown-project' | 'unknown-workspace' | 'workspace-path-missing';

export type TimelapseBuildResult =
  | { status: 'ready'; headSha: string; forkT: number | null; data: PackedTimelapseData }
  | { status: 'building'; phase: TimelapseBuildPhase; startedAt: number }
  | { status: 'failed'; error: string }
  | { status: 'not-found'; error: TimelapseNotFound }
  | { status: 'not-git' };

export interface TimelapseBuildService {
  get(target: TimelapseTarget): Promise<TimelapseBuildResult>;
  /** Resolves once no build is running (tests and shutdown). */
  idle(): Promise<void>;
}

export interface GitLayer {
  data: TimelapseData;
  commits: ReadonlyMap<string, CommitMeta>;
}

export interface BuildDeps {
  /** Runs `git -C <repo> <args>` and resolves with stdout. */
  git(repo: string, args: readonly string[]): Promise<string>;
  buildGit(input: { repo: string; ref: string; title: string }): Promise<GitLayer>;
  attribute(commits: Iterable<CommitMeta>): Promise<Attributes>;
  spendIndex(): SpendIndex;
  projectResolver(): Promise<ProjectResolver>;
  getProject(key: string): ProjectConfig | null;
  getWorkspace(id: string): WorkspaceRow | null;
  pathExists(path: string): Promise<boolean>;
  defaultBranch(repo: string, projectKey: string): string;
}

/** Variables that would point git at another repository than `repo`. */
const REPO_OVERRIDE_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

const defaultDeps: BuildDeps = {
  async git(repo, args) {
    const pinned = await hostGitEnv(repo);
    const env = { ...(pinned ?? process.env) };
    if (!pinned) for (const name of REPO_OVERRIDE_VARS) delete env[name];
    const { stdout } = await execFileAsync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env });
    return stdout;
  },
  async buildGit({ repo, ref, title }) {
    const [data, commits] = await Promise.all([buildTimelapseData({ repo, ref, title, env: await hostGitEnv(repo) }), readCommitMeta({ repo, ref })]);
    return { data, commits };
  },
  attribute: (commits) => attributeCommits(commits),
  spendIndex: getSpendIndex,
  projectResolver: buildProjectResolver,
  getProject: getProjectSync,
  getWorkspace: getWorkspaceById,
  async pathExists(path) {
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  },
  defaultBranch: resolveDefaultBranchForRepo,
};

interface ResolvedTarget {
  key: string;
  repo: string;
  ref: string;
  title: string;
  /** Workspace targets: the default branch the fork point is measured against. */
  forkBase: { defaultBranch: string } | null;
  /** The spend bucket filter, given the project resolver of the build. */
  belongs(resolver: ProjectResolver): (bucket: string) => boolean;
}

interface CacheEntry {
  headSha: string;
  git: GitLayer & { forkT: number | null };
  attribution: { attributes: Attributes; builtAt: number };
  resolver: ProjectResolver;
}

interface Build {
  phase: TimelapseBuildPhase;
  startedAt: number;
  done: Promise<void>;
}

function bucketRow(bucket: string): { issueId: string; agentId: string } {
  return bucket.startsWith('agent:') ? { issueId: '', agentId: bucket.slice('agent:'.length) } : { issueId: bucket, agentId: '' };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createTimelapseBuildService(overrides: Partial<BuildDeps> = {}): TimelapseBuildService {
  const deps: BuildDeps = { ...defaultDeps, ...overrides };
  const cache = new Map<string, CacheEntry>();
  const builds = new Map<string, Build>();
  const failures = new Map<string, { error: string; at: number }>();
  const refreshing = new Map<string, Promise<void>>();

  const remember = (key: string, entry: CacheEntry): void => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > LRU_TARGETS) cache.delete(cache.keys().next().value as string);
  };

  async function resolve(target: TimelapseTarget): Promise<ResolvedTarget | TimelapseBuildResult> {
    if (target.kind === 'project') {
      const project = deps.getProject(target.projectKey);
      if (!project) return { status: 'not-found', error: 'unknown-project' };
      if (project.workspace?.type === 'polyrepo') return { status: 'not-git' };
      if (!(await deps.pathExists(project.path))) return { status: 'not-git' };
      const projectKey = target.projectKey;
      return {
        key: `project:${projectKey}`,
        repo: project.path,
        ref: deps.defaultBranch(project.path, projectKey),
        title: project.name || projectKey,
        forkBase: null,
        belongs: (resolver) => (bucket) => projectOf(bucketRow(bucket), resolver) === projectKey,
      };
    }
    const row = deps.getWorkspace(target.workspaceId);
    if (!row) return { status: 'not-found', error: 'unknown-workspace' };
    if (row.isGitRepository === false) return { status: 'not-git' };
    if (!(await deps.pathExists(row.path))) return { status: 'not-found', error: 'workspace-path-missing' };
    const issue = row.issueId?.trim().toUpperCase() || null;
    return {
      key: `workspace:${row.id}`,
      repo: row.path,
      ref: 'HEAD',
      title: row.title || row.name,
      forkBase: { defaultBranch: deps.defaultBranch(row.path, row.projectId) },
      belongs: () => (bucket) => issue !== null && bucket === issue,
    };
  }

  async function revParse(repo: string, ref: string): Promise<string | TimelapseBuildResult> {
    try {
      const sha = (await deps.git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
      if (!/^[0-9a-f]{40,64}$/.test(sha)) return { status: 'failed', error: `git rev-parse ${ref} returned ${JSON.stringify(sha)}` };
      return sha;
    } catch (error) {
      const message = errorMessage(error);
      if (/not a git repository/i.test(message)) return { status: 'not-git' };
      return { status: 'failed', error: message };
    }
  }

  /** The committer time of `merge-base HEAD <default>`, or null when there is none or it is HEAD itself. */
  async function forkTime(repo: string, headSha: string, defaultBranch: string): Promise<number | null> {
    try {
      let base = defaultBranch;
      try {
        if ((await deps.git(repo, ['rev-parse', '--verify', '--quiet', `origin/${defaultBranch}`])).trim() !== '') base = `origin/${defaultBranch}`;
      } catch {
        // No remote-tracking branch: measure against the local one.
      }
      const forkSha = (await deps.git(repo, ['merge-base', headSha, base])).trim();
      if (forkSha === '' || forkSha === headSha) return null;
      const t = Number((await deps.git(repo, ['show', '-s', '--format=%ct', forkSha])).trim());
      return Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  }

  async function attributionLayer(git: GitLayer): Promise<{ attributes: Attributes; builtAt: number }> {
    return { attributes: await deps.attribute(git.commits.values()), builtAt: Date.now() };
  }

  function startBuild(resolved: ResolvedTarget, headSha: string, buildKey: string): Build {
    const build: Build = { phase: 'git', startedAt: Date.now(), done: Promise.resolve() };
    build.done = (async () => {
      try {
        const git = await deps.buildGit({ repo: resolved.repo, ref: headSha, title: resolved.title });
        const forkT = resolved.forkBase ? await forkTime(resolved.repo, headSha, resolved.forkBase.defaultBranch) : null;
        build.phase = 'attribution';
        const attribution = await attributionLayer(git);
        build.phase = 'spend';
        await deps.spendIndex().catchUp();
        const resolver = await deps.projectResolver();
        build.phase = 'assemble';
        remember(resolved.key, { headSha, git: { ...git, forkT }, attribution, resolver });
      } catch (error) {
        failures.set(buildKey, { error: errorMessage(error), at: Date.now() });
      } finally {
        builds.delete(buildKey);
      }
    })();
    builds.set(buildKey, build);
    return build;
  }

  /** Stale attribution: rebuild it in the background and keep serving the old one meanwhile. */
  function refreshAttribution(key: string, entry: CacheEntry): void {
    if (refreshing.has(key)) return;
    const refresh = (async () => {
      try {
        const [attribution, resolver] = await Promise.all([attributionLayer(entry.git), deps.projectResolver()]);
        const current = cache.get(key);
        if (current?.headSha === entry.headSha) remember(key, { ...current, attribution, resolver });
      } catch {
        // Keep the old layer; the next get past the age limit tries again.
      } finally {
        refreshing.delete(key);
      }
    })();
    refreshing.set(key, refresh);
  }

  function assemble(resolved: ResolvedTarget, entry: CacheEntry, spend: SpendIndex): TimelapseBuildResult {
    const { data, commits, forkT } = entry.git;
    const events = data.events;
    const startT = events.length > 0 ? events[0].t : (data.meta?.refDate ?? 0);
    const endT = Math.max(events.length > 0 ? events[events.length - 1].t : startT, data.meta?.refDate ?? startT);
    const tracks: Track[] = [];
    const prs = prTrack(commits.values());
    if (prs) tracks.push(prs);
    const spendStrip = spendTrack(spend.days(), resolved.belongs(entry.resolver), { startT, endT });
    if (spendStrip) tracks.push(spendStrip);
    const milestones = [...(data.milestones ?? []), ...forkMilestone(forkT)];
    const assembled: TimelapseData = {
      ...data,
      attributes: entry.attribution.attributes,
      ...(tracks.length > 0 ? { tracks } : {}),
      ...(milestones.length > 0 ? { milestones } : {}),
    };
    return { status: 'ready', headSha: entry.headSha, forkT, data: pack(assembled) };
  }

  return {
    async get(target) {
      const resolved = await resolve(target);
      if ('status' in resolved) return resolved;
      const head = await revParse(resolved.repo, resolved.ref);
      if (typeof head !== 'string') return head;
      const buildKey = `${resolved.key}\0${head}`;

      const entry = cache.get(resolved.key);
      if (entry?.headSha === head) {
        remember(resolved.key, entry);
        if (Date.now() - entry.attribution.builtAt >= ATTRIBUTION_MAX_AGE_MS) refreshAttribution(resolved.key, entry);
        const spend = deps.spendIndex();
        await spend.catchUp();
        return assemble(resolved, cache.get(resolved.key) ?? entry, spend);
      }

      const failure = failures.get(buildKey);
      if (failure) {
        if (Date.now() - failure.at < FAILURE_MEMO_MS) return { status: 'failed', error: failure.error };
        failures.delete(buildKey);
      }

      const build = builds.get(buildKey) ?? startBuild(resolved, head, buildKey);
      return { status: 'building', phase: build.phase, startedAt: build.startedAt };
    },
    async idle() {
      while (builds.size > 0 || refreshing.size > 0) {
        await Promise.all([...[...builds.values()].map((build) => build.done), ...refreshing.values()]);
      }
    },
  };
}

let processService: TimelapseBuildService | null = null;

/** The process-wide service the timelapse routes use. */
export function getTimelapseBuildService(): TimelapseBuildService {
  processService ??= createTimelapseBuildService();
  return processService;
}
