import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { defaultRunWorkspace } from './spawn-prep.js';
import { mergeBranchIntoWorkspace, type WorkspaceRepository } from '../git/private-worktree.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import type { XBriefItem } from '../xbrief/types.js';
import { spanningExclusion } from '../workspace-manager/spanning-exclusion.js';

const execAsync = promisify(exec);

export interface SlotMergeIssue {
  issueId: string;
  featureWorkspace?: string;
  slotBranch?: string;
  slotWorkspace?: string;
}

export interface SlotMergeEvidence {
  verifyCommands: string[];
  expectedOutputs: string[];
  commandOutputs: Array<{ command: string; stdout: string; stderr: string }>;
  mergeOutput?: { stdout: string; stderr: string };
  /** Per-repo merge outputs for polyrepo slots (one entry per nested repo merged). */
  repoMergeOutputs?: Array<{ repoKey: string; stdout: string; stderr: string }>;
}

export interface SlotMergeResult {
  verified: boolean;
  merged: boolean;
  conflicts: boolean;
  evidence: SlotMergeEvidence;
  failure?: string;
}

export interface SlotMergeDeps {
  /** `env` is given for the git commands only, never for the item's verify commands. */
  run: (command: string, cwd: string, env?: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string }>;
  /** Polyrepo-aware repo roots for a workspace path. Defaults to the canonical resolver. */
  resolveRepoRoots: (issueId: string, workspacePath: string) => WorkspaceRepoRoot[];
  /** PAN-6850: the trusted git environment of a root (`workspaceRootGitEnv`). */
  gitEnvFor: (issueId: string, root: Pick<WorkspaceRepoRoot, 'repoKey' | 'dir'>) => Promise<NodeJS.ProcessEnv>;
  /**
   * PAN-6855: merge a slot branch into a workspace repository (`mergeBranchIntoWorkspace`), never with git
   * in the workspace: an agent makes both branches, and a submodule's config there can name a command.
   * Rejects, with the workspace unchanged, when it does not merge.
   */
  mergeBranch: (workspace: WorkspaceRepository, branch: string) => Promise<{ stdout: string; stderr: string }>;
}

export interface SlotMergeOptions {
  deps?: Partial<SlotMergeDeps>;
}

export async function verifyAndMergeSlot(
  issue: string | SlotMergeIssue,
  slotIndex: number,
  item: XBriefItem,
  options: SlotMergeOptions = {},
): Promise<SlotMergeResult> {
  const issueId = typeof issue === 'string' ? issue : issue.issueId;
  const featureWorkspace = typeof issue === 'string'
    ? defaultRunWorkspace(issue)
    : issue.featureWorkspace ?? defaultRunWorkspace(issue.issueId);
  const slotWorkspace = typeof issue === 'string' ? `${featureWorkspace}-slot-${slotIndex}` : issue.slotWorkspace ?? `${featureWorkspace}-slot-${slotIndex}`;
  const slotBranch = typeof issue === 'string' ? `feature/${issueId.toLowerCase()}-slot-${slotIndex}` : issue.slotBranch ?? `feature/${issueId.toLowerCase()}-slot-${slotIndex}`;
  const deps: SlotMergeDeps = {
    run: async (command, cwd, env) => execAsync(command, { cwd, ...(env ? { env } : {}) }),
    resolveRepoRoots: resolveWorkspaceRepoRoots,
    gitEnvFor: (id, root) => workspaceRootGitEnv(id, root),
    mergeBranch: mergeBranchIntoWorkspace,
    ...options.deps,
  };
  const verifyCommands = item.metadata?.verify_commands ?? [];
  const expectedOutputs = item.metadata?.expected_outputs ?? [];
  const evidence: SlotMergeEvidence = {
    verifyCommands,
    expectedOutputs,
    commandOutputs: [],
  };

  if (!Number.isInteger(slotIndex) || slotIndex < 1) {
    return { verified: false, merged: false, conflicts: false, evidence, failure: `Invalid slot index: ${slotIndex}` };
  }
  const spanning = spanningExclusion(issueId, 'swarm slots'); // PAN-6944: before any verify command or merge
  if (spanning) return { verified: false, merged: false, conflicts: false, evidence, failure: spanning };
  if (verifyCommands.length === 0) {
    return { verified: false, merged: false, conflicts: false, evidence, failure: `Item ${item.id} has no verify_commands` };
  }
  if (expectedOutputs.length === 0) {
    return { verified: false, merged: false, conflicts: false, evidence, failure: `Item ${item.id} has no expected_outputs` };
  }

  for (const command of verifyCommands) {
    try {
      const output = await deps.run(command, slotWorkspace);
      evidence.commandOutputs.push({ command, stdout: output.stdout, stderr: output.stderr });
    } catch (error) {
      const failed = commandFailure(error);
      evidence.commandOutputs.push({ command, stdout: failed.stdout, stderr: failed.stderr });
      return {
        verified: false,
        merged: false,
        conflicts: false,
        evidence,
        failure: `Verify command failed for ${item.id}: ${command}`,
      };
    }
  }

  // PAN-3691: never report a merge when the slot branch carries no unmerged
  // current-item work. Count base..slot commits per real repo root (the
  // polyrepo wrapper is excluded by the resolver, so outer bookkeeping/setup
  // commits cannot satisfy the gate). A zero total means either a fresh slot
  // whose agent died before committing, or a slot branch reused after its
  // earlier work already merged — both must surface, not complete silently.
  const slotRoots = deps.resolveRepoRoots(issueId, slotWorkspace);
  if (slotRoots.some(root => root.degradedPolyrepo)) {
    return {
      verified: true,
      merged: false,
      conflicts: false,
      evidence,
      failure: `Could not resolve polyrepo roots for slot ${slotIndex} — refusing to infer a merge`,
    };
  }
  const refused = (error: unknown, repoMergeOutputs?: SlotMergeEvidence['repoMergeOutputs']): SlotMergeResult => ({
    verified: true,
    merged: false,
    conflicts: false,
    evidence: { ...evidence, ...(repoMergeOutputs ? { repoMergeOutputs } : {}) },
    failure: error instanceof Error ? error.message : String(error),
  });
  const aheadByRepo = new Map<string, number>();
  for (const root of slotRoots) {
    let env: NodeJS.ProcessEnv;
    try {
      env = await deps.gitEnvFor(issueId, root);
    } catch (error) {
      return refused(error);
    }
    aheadByRepo.set(root.repoKey, await aheadCount(deps.run, root.dir, root.sourceBranch, slotBranch, env));
  }
  const rootsWithWork = slotRoots.filter(root => (aheadByRepo.get(root.repoKey) ?? 0) > 0);
  if (rootsWithWork.length === 0) {
    return {
      verified: true,
      merged: false,
      conflicts: false,
      evidence,
      failure: `Slot branch ${slotBranch} has no unmerged current-item changes in any repo — refusing to mark item ${item.id} merged`,
    };
  }

  const isPolyrepo = slotRoots.some(root => root.isPolyrepo);
  if (!isPolyrepo) {
    let env: NodeJS.ProcessEnv;
    try {
      env = await deps.gitEnvFor(issueId, { repoKey: slotRoots[0]!.repoKey, dir: featureWorkspace });
    } catch (error) {
      return refused(error);
    }
    try {
      const mergeOutput = await deps.mergeBranch({ dir: featureWorkspace, env }, slotBranch);
      evidence.mergeOutput = mergeOutput;
      return { verified: true, merged: true, conflicts: false, evidence };
    } catch (error) {
      const failed = commandFailure(error);
      evidence.mergeOutput = { stdout: failed.stdout, stderr: failed.stderr };
      return {
        verified: true,
        merged: false,
        conflicts: true,
        evidence,
        failure: `Slot branch ${slotBranch} did not merge cleanly`,
      };
    }
  }

  // Polyrepo: the wrapper holds no slot branch. Merge each nested slot branch
  // into its feature-branch checkout inside the base feature workspace.
  const baseRoots = new Map(
    deps.resolveRepoRoots(issueId, featureWorkspace).map(root => [root.repoKey, root]),
  );
  const repoMergeOutputs: Array<{ repoKey: string; stdout: string; stderr: string }> = [];
  for (const root of rootsWithWork) {
    const baseRoot = baseRoots.get(root.repoKey);
    if (!baseRoot) {
      return {
        verified: true,
        merged: false,
        conflicts: false,
        evidence: { ...evidence, repoMergeOutputs },
        failure: `No base feature-workspace checkout for repo ${root.repoKey} — cannot integrate slot ${slotIndex}`,
      };
    }
    let env: NodeJS.ProcessEnv;
    try {
      env = await deps.gitEnvFor(issueId, baseRoot);
    } catch (error) {
      return refused(error, repoMergeOutputs);
    }
    try {
      const output = await deps.mergeBranch({ dir: baseRoot.dir, env }, slotBranch);
      repoMergeOutputs.push({ repoKey: root.repoKey, stdout: output.stdout, stderr: output.stderr });
    } catch (error) {
      const failed = commandFailure(error);
      repoMergeOutputs.push({ repoKey: root.repoKey, stdout: failed.stdout, stderr: failed.stderr });
      return {
        verified: true,
        merged: false,
        conflicts: true,
        evidence: { ...evidence, repoMergeOutputs },
        failure: `Slot branch ${slotBranch} did not merge cleanly into ${root.repoKey}`,
      };
    }
  }
  return { verified: true, merged: true, conflicts: false, evidence: { ...evidence, repoMergeOutputs } };
}

/** Count base..branch commits in one repo; a missing branch or repo means zero. */
async function aheadCount(
  run: SlotMergeDeps['run'],
  cwd: string,
  baseBranch: string,
  branch: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  try {
    const { stdout } = await run(
      `git rev-list --count ${JSON.stringify(baseBranch)}..${JSON.stringify(branch)}`,
      cwd,
      env,
    );
    const count = Number(stdout.trim());
    return Number.isFinite(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

function commandFailure(error: unknown): { stdout: string; stderr: string } {
  const partial = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return {
    stdout: typeof partial.stdout === 'string' ? partial.stdout : '',
    stderr: typeof partial.stderr === 'string'
      ? partial.stderr
      : typeof partial.message === 'string'
        ? partial.message
        : String(error),
  };
}
