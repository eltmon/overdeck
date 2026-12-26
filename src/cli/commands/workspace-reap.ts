import { exitCli } from '../exit.js';
import { execFile } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { createInterface } from 'readline/promises';
import { promisify } from 'util';
import { join } from 'path';
import chalk from 'chalk';
import { getOverdeckHome } from '../../lib/paths.js';
import { getAgentState } from '../../lib/agents.js';
import { inferIssueIdFromStackContainerName } from '../../lib/workspace/stack-health.js';
import { removeComposeProjectNetworks, workspaceComposeArgs } from '../../lib/workspace-manager/docker.js';
import { readVolumeUse, settleStackVolumes } from '../../lib/workspace-manager/kept-volumes.js';
import {
  findOrphanedWorkspaceNetworks,
  removeOrphanedWorkspaceNetwork,
  type OrphanedWorkspaceNetwork,
} from '../../lib/workspace/orphan-networks.js';

const execFileAsync = promisify(execFile);
const ACTIVE_AGENT_STATUSES = new Set(['running', 'starting']);

export interface WorkspaceReapOptions {
  days?: string;
  apply?: boolean;
  yes?: boolean;
}

interface DockerInspectContainer {
  Id?: string;
  Name?: string;
  Created?: string;
  Config?: {
    Labels?: Record<string, string>;
  };
  State?: {
    Status?: string;
    ExitCode?: number;
  };
}

export interface ReapCandidate {
  project: string;
  issueId: string;
  reason: string;
  ageDays: number;
  containers: Array<{
    id: string;
    name: string;
    status: string;
    exitCode: number;
    createdAt: string;
  }>;
  composeFiles: string[];
  workingDir?: string;
}

interface CandidateGroup {
  project: string;
  issueId: string;
  containers: ReapCandidate['containers'];
  composeFiles: Set<string>;
  workingDir?: string;
  reasons: string[];
  oldestBadCreatedMs: number;
}

export function parseReapDays(value: string | undefined): number {
  const raw = value ?? '7';
  const days = Number.parseInt(raw, 10);
  if (!Number.isInteger(days) || days < 0 || String(days) !== raw.trim()) {
    throw new Error(`--days must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return days;
}

function normalizeIssueId(value: string): string {
  return value.toLowerCase().replace(/^feature-/, '').replace(/[^a-z0-9-]/g, '-');
}

/**
 * Extract the issue token from a compose project name or container name,
 * regardless of the declared compose-project prefix (overdeck-, myn-, or
 * none) — PAN-3049. Returns null when no `feature-<issue>` token is present
 * (e.g. shared infra like overdeck-traefik).
 */
function issueIdFromProject(project: string): string | null {
  const inferred = inferIssueIdFromStackContainerName(project);
  return inferred ? normalizeIssueId(inferred) : null;
}

function parseComposeFiles(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map(file => file.trim())
    .filter(Boolean);
}

function isBadContainer(status: string, exitCode: number): string | null {
  if (status === 'created') return 'Created';
  if (status === 'exited' && exitCode !== 0) return `Exited (${exitCode})`;
  return null;
}

export function collectWorkspaceReapCandidatesFromInspect(
  containers: DockerInspectContainer[],
  cutoffMs: number,
  nowMs: number = Date.now(),
): ReapCandidate[] {
  const groups = new Map<string, CandidateGroup>();

  for (const container of containers) {
    const labels = container.Config?.Labels ?? {};
    const name = (container.Name ?? '').replace(/^\//, '');
    const project = labels['com.docker.compose.project'] ?? name.split('-').slice(0, -2).join('-');
    // PAN-3049: a reap candidate is any container/project carrying a
    // `feature-<issue>` token, regardless of declared compose-project prefix
    // (overdeck-, myn-, or none) — not just the overdeck- fallback.
    const issueId = issueIdFromProject(project) ?? issueIdFromProject(name);
    if (!issueId) continue;

    const status = (container.State?.Status ?? '').toLowerCase();
    const exitCode = container.State?.ExitCode ?? 0;
    const reason = isBadContainer(status, exitCode);
    if (!reason) continue;

    const createdMs = Date.parse(container.Created ?? '');
    if (!Number.isFinite(createdMs) || createdMs > cutoffMs) continue;

    const id = container.Id ?? '';
    if (!id) continue;

    let group = groups.get(project);
    if (!group) {
      group = {
        project,
        issueId,
        containers: [],
        composeFiles: new Set(),
        workingDir: labels['com.docker.compose.project.working_dir'],
        reasons: [],
        oldestBadCreatedMs: createdMs,
      };
      groups.set(project, group);
    }

    for (const file of parseComposeFiles(labels['com.docker.compose.project.config_files'])) {
      if (existsSync(file)) group.composeFiles.add(file);
    }
    if (!group.workingDir && labels['com.docker.compose.project.working_dir']) {
      group.workingDir = labels['com.docker.compose.project.working_dir'];
    }
    group.oldestBadCreatedMs = Math.min(group.oldestBadCreatedMs, createdMs);
    group.containers.push({
      id,
      name,
      status,
      exitCode,
      createdAt: container.Created ?? '',
    });
    group.reasons.push(`${name}: ${reason}`);
  }

  return [...groups.values()]
    .map(group => ({
      project: group.project,
      issueId: group.issueId,
      reason: group.reasons.join(', '),
      ageDays: Math.floor((nowMs - group.oldestBadCreatedMs) / 86_400_000),
      containers: group.containers,
      composeFiles: [...group.composeFiles],
      workingDir: group.workingDir,
    }))
    .sort((a, b) => b.ageDays - a.ageDays || a.project.localeCompare(b.project));
}

function collectActiveAgentIssueIds(): Set<string> {
  const activeIssues = new Set<string>();
  const agentsDir = join(getOverdeckHome(), 'agents');
  if (!existsSync(agentsDir)) return activeIssues;

  for (const dir of readdirSync(agentsDir)) {
    try {
      const state = getAgentState(dir);
      if (!state?.issueId || !state.status || !ACTIVE_AGENT_STATUSES.has(state.status)) continue;
      activeIssues.add(normalizeIssueId(state.issueId));
    } catch {}
  }

  return activeIssues;
}

async function listMatchingContainerIds(): Promise<string[]> {
  // PAN-3049: match `feature-` anywhere in the name, not just the
  // overdeck- fallback prefix, so myn-feature-* (or any other declared
  // prefix) containers are discovered too. The per-container/per-project
  // issue-token check in collectWorkspaceReapCandidatesFromInspect still
  // filters out anything without a resolvable `feature-<issue>` token.
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    'name=feature-',
    '--format',
    '{{.ID}}',
  ], { encoding: 'utf-8' });
  return stdout.trim().split('\n').map(line => line.trim()).filter(Boolean);
}

async function inspectContainers(ids: string[]): Promise<DockerInspectContainer[]> {
  if (ids.length === 0) return [];
  const { stdout } = await execFileAsync('docker', [
    'inspect',
    ...ids,
    '--format',
    '{{json .}}',
  ], { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024 });
  return stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function confirmApply(total: number, yes: boolean | undefined): Promise<boolean> {
  if (yes) {
    console.log(chalk.dim('  --yes given; skipping interactive confirmation.'));
    return true;
  }

  if (!process.stdin.isTTY) {
    console.error(chalk.red('✗ --apply requires an interactive terminal, or pass --yes for non-interactive use.'));
    return false;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const expected = String(total);
    const answer = (
      await rl.question(chalk.bold(`Type "${expected}" to reap these workspace stack(s) and network(s), anything else to cancel: `))
    ).trim();
    return answer === expected;
  } finally {
    rl.close();
  }
}

async function composeDown(candidate: ReapCandidate): Promise<void> {
  // PAN-6449 review fix: a project whose template puts services behind the
  // `ui` profile (frontend, server, the one-shot init/init-perms) needs
  // --profile ui on `down`, or those containers, their volumes and the
  // network survive reap. The -p-only fallback (no compose files found) is
  // unchanged — a -p-only down already removes a project's containers by
  // label, profiled or not.
  const args = candidate.composeFiles.length > 0
    ? [...workspaceComposeArgs(candidate.composeFiles, candidate.project, { ui: true }), 'down', '--remove-orphans']
    : ['compose', '-p', candidate.project, 'down', '--remove-orphans'];
  const before = await readVolumeUse().catch(() => null);
  await execFileAsync('docker', args, {
    cwd: candidate.workingDir && existsSync(candidate.workingDir) ? candidate.workingDir : process.cwd(),
    encoding: 'utf-8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  // PAN-3900: compose down leaves the project's networks behind when a
  // foreign container (traefik) is attached; remove them explicitly.
  await removeComposeProjectNetworks(candidate.project);
  // PAN-7308: caches go; a database gets its date.
  for (const step of (await settleStackVolumes(candidate.project, before)).steps) console.log(chalk.dim(`  ${step}`));
}

function printCandidates(candidates: ReapCandidate[], apply: boolean | undefined): void {
  if (candidates.length === 0) {
    console.log(chalk.green('No orphaned workspace Docker stacks found.'));
    return;
  }

  console.log(chalk.bold(`${apply ? 'Will reap' : 'Would reap'} ${candidates.length} workspace Docker stack(s):`));
  console.log('');
  for (const candidate of candidates) {
    console.log(`${chalk.cyan(candidate.project)} (${candidate.issueId.toUpperCase()}, ${candidate.ageDays}d old)`);
    console.log(`  ${candidate.reason}`);
    if (candidate.composeFiles.length > 0) {
      console.log(chalk.dim(`  compose: ${candidate.composeFiles.join(', ')}`));
    } else {
      console.log(chalk.yellow('  compose: no existing config file label found; using project-name cleanup'));
    }
  }
  console.log('');
  if (!apply) {
    console.log(chalk.dim('Dry run only. Re-run with --apply to remove the containers, networks and caches; a database stays for 7 days.'));
  }
}

function printOrphanNetworks(networks: OrphanedWorkspaceNetwork[], apply: boolean | undefined): void {
  if (networks.length === 0) {
    console.log(chalk.green('No orphaned workspace Docker networks found.'));
    return;
  }
  console.log(chalk.bold(`${apply ? 'Will remove' : 'Would remove'} ${networks.length} orphaned workspace Docker network(s):`));
  console.log(chalk.dim('  (compose-labeled workspace network, no attached containers, workspace directory gone)'));
  for (const network of networks) {
    console.log(`${chalk.cyan(network.name)} (${network.issueId}; ${network.workspacePath} absent)`);
  }
  console.log('');
  if (!apply) {
    console.log(chalk.dim('Dry run only. Re-run with --apply to remove these networks.'));
  }
}

export async function workspaceReapCommand(options: WorkspaceReapOptions = {}): Promise<void> {
  let days: number;
  try {
    days = parseReapDays(options.days);
  } catch (error: any) {
    console.error(chalk.red(`✗ ${error.message}`));
    return exitCli(1);
  }

  const cutoffMs = Date.now() - days * 86_400_000;
  let containers: DockerInspectContainer[];
  try {
    const ids = await listMatchingContainerIds();
    containers = await inspectContainers(ids);
  } catch (error: any) {
    console.error(chalk.red(`✗ Failed to query Docker containers: ${error.message ?? error}`));
    return exitCli(1);
  }

  const activeAgentIssueIds = collectActiveAgentIssueIds();
  const candidates = collectWorkspaceReapCandidatesFromInspect(containers, cutoffMs)
    .filter(candidate => {
      if (!activeAgentIssueIds.has(candidate.issueId)) return true;
      console.log(chalk.yellow(`Skipping ${candidate.project}: active agent state exists for ${candidate.issueId.toUpperCase()}`));
      return false;
    });

  let orphanNetworks: OrphanedWorkspaceNetwork[] = [];
  try {
    orphanNetworks = await findOrphanedWorkspaceNetworks(
      new Set([...activeAgentIssueIds].map(id => id.toUpperCase())),
    );
  } catch (error: any) {
    console.error(chalk.yellow(`Could not list Docker networks: ${error.message ?? error}`));
  }

  printCandidates(candidates, options.apply);
  printOrphanNetworks(orphanNetworks, options.apply);
  const total = candidates.length + orphanNetworks.length;
  if (!options.apply || total === 0) return;

  const confirmed = await confirmApply(total, options.yes);
  if (!confirmed) {
    console.log(chalk.green('Cancelled — no Docker stacks or networks were reaped.'));
    return;
  }

  for (const candidate of candidates) {
    try {
      await composeDown(candidate);
      console.log(chalk.green(`✓ Reaped ${candidate.project}`));
    } catch (error: any) {
      console.error(chalk.red(`✗ Failed to reap ${candidate.project}: ${error.message ?? error}`));
      process.exitCode = 1;
    }
  }

  for (const network of orphanNetworks) {
    try {
      await removeOrphanedWorkspaceNetwork(network);
      console.log(chalk.green(`✓ Removed network ${network.name}`));
    } catch (error: any) {
      console.error(chalk.red(`✗ Failed to remove network ${network.name}: ${error.message ?? error}`));
      process.exitCode = 1;
    }
  }
}
