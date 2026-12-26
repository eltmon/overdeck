import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Effect } from 'effect';

import { AGENTS_DIR } from '../paths.js';
import { listKeptVolumes } from '../workspace-manager/kept-volumes.js';
import { listSessionNames } from '../tmux.js';
import { getWorkspaceForIssue } from '../workspaces/resolver.js';

const execFileAsync = promisify(execFile);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface DockerObject {
  name: string;
  composeProject: string;
}

/** What one issue still has in Docker, from one per-pass snapshot. */
export interface IssueDockerResidue {
  /** A container or network of the issue's compose project exists. */
  stack: boolean;
  /** A volume of the issue's compose project exists that no clean-up has decided about. */
  volumes: boolean;
}

export interface ClosedIssueResidueSnapshot {
  /** null when any of the three Docker reads failed: treat Docker as unknown. */
  docker: { containers: DockerObject[]; networks: DockerObject[]; volumeProjects: string[] } | null;
  /** Live agent ids (selected backend) plus tmux session names. */
  sessionNames: ReadonlySet<string>;
}

function parseDockerObjectLine(line: string): DockerObject {
  const [name = '', composeProject = ''] = line.split('\t');
  return { name, composeProject };
}

async function dockerLines(args: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', args, { timeout: 30_000 });
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * PAN-6066: one Docker snapshot, one session list, answered once per reaper
 * pass instead of once per closed issue. See `issueDockerResidue` and
 * `hasClosedIssueResidue` for how a single issue reads it.
 */
export async function collectClosedIssueResidueSnapshot(
  liveAgentIds: Iterable<string>,
): Promise<ClosedIssueResidueSnapshot> {
  let docker: ClosedIssueResidueSnapshot['docker'];
  try {
    const [containerLines, networkLines, volumeLines] = await Promise.all([
      dockerLines(['ps', '-a', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}']),
      dockerLines(['network', 'ls', '--format', '{{.Name}}\t{{.Label "com.docker.compose.project"}}']),
      dockerLines(['volume', 'ls', '--filter', 'label=com.docker.compose.project', '--format', '{{.Name}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.volume"}}']),
    ]);
    const kept = new Set((await listKeptVolumes()).map((volume) => volume.volume));
    docker = {
      containers: containerLines.map(parseDockerObjectLine),
      networks: networkLines.map(parseDockerObjectLine),
      // PAN-7308: a volume that has its date, or that is never removed, is no reason to look at the issue again.
      volumeProjects: volumeLines.flatMap((line) => {
        const [name = '', project = '', label = ''] = line.split('\t');
        return kept.has(name) || name !== `${project}_${label}` ? [] : [project];
      }),
    };
  } catch {
    docker = null;
  }

  let tmuxNames: readonly string[] = [];
  try {
    tmuxNames = await Effect.runPromise(listSessionNames());
  } catch {
    tmuxNames = [];
  }

  const sessionNames = new Set<string>(liveAgentIds);
  for (const name of tmuxNames) sessionNames.add(name);

  return { docker, sessionNames };
}

/** null = Docker unreadable (reapIssueResidue then tears down unconditionally; the gate treats it as no Docker residue). */
export function issueDockerResidue(
  snapshot: ClosedIssueResidueSnapshot,
  issueId: string,
): IssueDockerResidue | null {
  if (!snapshot.docker) return null;
  const featureFolder = `feature-${issueId.toLowerCase()}`;
  const containerPattern = new RegExp(`^.+-${escapeRegex(featureFolder)}-[a-z0-9-]+-\\d+$`);
  const composeMatches = (project: string): boolean =>
    project === featureFolder || project.endsWith(`-${featureFolder}`);

  const stack =
    snapshot.docker.containers.some((c) => containerPattern.test(c.name) || composeMatches(c.composeProject)) ||
    snapshot.docker.networks.some((n) =>
      n.name === `${featureFolder}_devnet` || n.name.endsWith(`-${featureFolder}_devnet`) || composeMatches(n.composeProject));

  const volumes = snapshot.docker.volumeProjects.some((project) => composeMatches(project));

  return { stack, volumes };
}

/** Memoizes one `git for-each-ref` per project path for the snapshot's lifetime. */
export function createBranchRefIndex(): (projectPath: string, issueId: string) => Promise<boolean> {
  const cache = new Map<string, Promise<ReadonlySet<string>>>();

  function refsForProject(projectPath: string): Promise<ReadonlySet<string>> {
    let cached = cache.get(projectPath);
    if (!cached) {
      cached = execFileAsync(
        'git',
        ['for-each-ref', '--format=%(refname)', 'refs/heads/feature', 'refs/remotes/origin/feature'],
        { cwd: projectPath, timeout: 30_000 },
      )
        .then(({ stdout }) => new Set(stdout.split('\n').map((line) => line.trim()).filter(Boolean)))
        .catch(() => new Set<string>());
      cache.set(projectPath, cached);
    }
    return cached;
  }

  return async (projectPath, issueId) => {
    const refs = await refsForProject(projectPath);
    const idLower = issueId.toLowerCase();
    if (refs.has(`refs/heads/feature/${idLower}`) || refs.has(`refs/remotes/origin/feature/${idLower}`)) return true;
    const workerPattern = new RegExp(`^refs/heads/feature/${escapeRegex(idLower)}-worker-\\d+$`);
    for (const ref of refs) {
      if (workerPattern.test(ref)) return true;
    }
    return false;
  };
}

function hasLiveWorkspaceRow(issueId: string): boolean {
  try {
    return getWorkspaceForIssue(issueId.toUpperCase()) !== null;
  } catch {
    return false;
  }
}

/**
 * FR-4e: a direct `pending.lock` or `*.sock` child, or a `codex-home*` child
 * directory holding anything other than `sessions` — the entries
 * `pruneAgentStateDir` removes (`src/lib/agents/state-dir-removal.ts`).
 */
async function hasPrunableAgentState(issueId: string): Promise<boolean> {
  const idLower = issueId.toLowerCase();
  for (const dirName of [`agent-${idLower}`, `planning-${idLower}`]) {
    let entries;
    try {
      entries = await readdir(join(AGENTS_DIR, dirName), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'pending.lock' || entry.name.endsWith('.sock')) return true;
      if (!entry.isDirectory() || !entry.name.startsWith('codex-home')) continue;
      try {
        const children = await readdir(join(AGENTS_DIR, dirName, entry.name), { withFileTypes: true });
        if (children.some((child) => child.name !== 'sessions')) return true;
      } catch {
        // Unreadable codex-home child dir: no residue from it.
      }
    }
  }
  return false;
}

/**
 * FR-4: whether an `agent-<issue>` directory's issue still has anything the
 * reaper could act on. Checked cheapest first: live session, Docker, workspace
 * folder, live registry row, prunable agent-state entry, feature branch.
 */
export async function hasClosedIssueResidue(
  snapshot: ClosedIssueResidueSnapshot,
  hasBranch: (projectPath: string, issueId: string) => Promise<boolean>,
  projectPath: string,
  issueId: string,
): Promise<boolean> {
  const idLower = issueId.toLowerCase();
  const sessionPattern = new RegExp(`^(agent|planning|review|test|merge|inspect|strike)-${escapeRegex(idLower)}(?:-|$)`);
  for (const name of snapshot.sessionNames) {
    if (sessionPattern.test(name)) return true;
  }

  const docker = issueDockerResidue(snapshot, issueId);
  if (docker && (docker.stack || docker.volumes)) return true;

  if (existsSync(join(projectPath, 'workspaces', `feature-${idLower}`))) return true;

  if (hasLiveWorkspaceRow(issueId)) return true;

  if (await hasPrunableAgentState(issueId)) return true;

  return hasBranch(projectPath, issueId);
}
