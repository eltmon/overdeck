/**
 * Push a workspace's feature branch to origin with an explicit refspec (PAN-4683).
 *
 * Standard workspaces track their same-named branch on origin. Planning still
 * uses an explicit refspec so the destination is deterministic for legacy or
 * custom checkouts too. This never changes `@{u}`, never forces, never skips
 * hooks, and reports instead of throwing.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { RALLY_ID_LOWER } from '../issue-id-pattern.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import { ticketTextRefusal } from '../work/ticket-text-check.js';

const execFileAsync = promisify(execFile);
const PUSH_TIMEOUT_MS = 120_000;

export interface FeatureBranchPushResult {
  pushed: boolean;
  reason?: string;
  /** PAN-7128: true when push_policy forbids the push; nothing ran. */
  skipped?: boolean;
}

/** PAN-7128: the issue a `feature/<issue>` branch belongs to, or null. */
function issueIdFromBranch(branch: string): string | null {
  const match = new RegExp(`^feature/(${RALLY_ID_LOWER}|[a-z]+-\\d+)$`).exec(branch);
  return match ? match[1]!.toUpperCase() : null;
}

function firstStderrLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split('\n')[0] ?? 'push failed';
}

export async function pushFeatureBranch(input: {
  cwd: string;
  branch: string;
  /** PAN-6735: the workspace's trusted git environment (`resolvePlanningWorkspaceGit`); `hostGitEnv` by default. */
  env?: NodeJS.ProcessEnv;
  execImpl?: typeof execFileAsync;
}): Promise<FeatureBranchPushResult> {
  const { branch } = input;
  const issueId = issueIdFromBranch(branch);
  const refusal = issueId ? operatorPushRefusal(issueId) : null;
  if (refusal) return { pushed: false, reason: refusal, skipped: true };
  const exec = input.execImpl ?? execFileAsync;
  const cwd = input.cwd;
  let opts: { cwd: string; env?: NodeJS.ProcessEnv };
  try {
    const env = input.env ?? await hostGitEnv(cwd);
    opts = env ? { cwd, env } : { cwd };
  } catch (error) {
    return { pushed: false, reason: (error as Error).message };
  }

  let head: string;
  try {
    head = (await exec('git', ['symbolic-ref', '--short', 'HEAD'], opts)).stdout.trim();
  } catch {
    return { pushed: false, reason: 'HEAD is detached' };
  }
  if (head !== branch) return { pushed: false, reason: `HEAD is on ${head}, expected ${branch}` };

  try {
    const { stdout } = await exec('git', ['remote'], opts);
    if (!stdout.split('\n').some(line => line.trim() === 'origin')) return { pushed: false, reason: 'no origin remote' };
  } catch (error) {
    return { pushed: false, reason: firstStderrLine(error) };
  }

  const ticketText = issueId ? await ticketTextRefusal(issueId, cwd, opts.env) : null;
  if (ticketText) return { pushed: false, reason: ticketText };

  try {
    await exec('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { ...opts, timeout: PUSH_TIMEOUT_MS });
    return { pushed: true };
  } catch (error) {
    return { pushed: false, reason: firstStderrLine(error) };
  }
}
