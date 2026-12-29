/**
 * PAN-5489: run `pan workspace create` for an issue spawn.
 *
 * Resolves to the failure message, or null on success, and never rejects: a
 * rejected `Effect.promise` is a defect that a try/catch around `yield*` does
 * not see, so the caller would otherwise answer an unlogged 500 with no message.
 */
import { execFile, type ExecOptions } from 'node:child_process';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { buildChildEnvWithoutTmux } from '../../../../lib/child-env.js';
import { hostGitEnv } from '../../../../lib/git/folder-git.js';
import { resolvePlanHome } from '../../../../lib/pan-dir/paths.js';
import { findPlan } from '../../../../lib/xbrief/io.js';
import { findIssuePlan } from '../../../../lib/xbrief/issue-plan-lookup.js';

const execFileAsync = promisify(execFile);

/** The shape of the promisified `exec` the spawn route passes in. */
export type SpawnExec = (command: string, options: ExecOptions & { encoding: BufferEncoding }) => Promise<unknown>;

/** The failure message, or null on success. Never rejects. */
export async function runSpawnWorkspaceCreate(
  issueId: string,
  projectPath: string,
  exec: SpawnExec,
): Promise<string | null> {
  const nodeDir = dirname(process.execPath);
  try {
    await exec(`pan workspace create ${issueId} --local`, {
      cwd: projectPath,
      encoding: 'utf-8',
      timeout: 60000,
      env: buildChildEnvWithoutTmux(process.env, { PATH: `${nodeDir}:${process.env.PATH ?? ''}` }),
    });
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[spawn-issue] pan workspace create failed for ${issueId}: ${message}`);
    return message;
  }
}

/**
 * PAN-7978: is there no plan that a new workspace of this issue could find? The plan can be in the main checkout or the
 * local plan store, or on the feature branch, which is fetched once because it may exist only on the remote.
 */
export async function planMissing({ issueId, projectPath, workspacePath }: {
  issueId: string;
  projectPath: string;
  workspacePath: string;
}): Promise<boolean> {
  if (await Effect.runPromise(findPlan(workspacePath))) return false;
  const projectRoot = resolvePlanHome(projectPath);
  const found = () => findIssuePlan({ issueId, projectRoot, localWorkspace: workspacePath });
  if (await found()) return false;
  const branch = `feature/${issueId.toLowerCase()}`;
  try {
    await execFileAsync('git', ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: projectRoot, env: await hostGitEnv(projectRoot), timeout: 10_000,
    });
  } catch {
    return true; // No such branch, or no answer from the remote.
  }
  return !(await found());
}

/** The body of the 422 for a start without a plan. */
export function missingPlanBody(issueId: string) {
  return {
    error: `No workspace xBRIEF found for ${issueId}. Work agents require a finalized plan.`,
    hint: 'Run planning first, or use auto-start to synthesize a plan before starting the work agent.',
    issueId,
  };
}
