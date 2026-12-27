/**
 * How far a plan home's branch has drifted from its upstream (PAN-7324).
 *
 * A push of planning files that stops leaves its commits on the local branch, and every later push stops there too. The
 * verbs say so where they run; this says it for as long as it lasts. It counts what the next push would send: the commits
 * with planning files whose change the upstream lacks. The limits are those above which a verb leaves a conflict to a person.
 * A branch that is only behind has not drifted: the readers of plans look at the upstream.
 *
 * It reads the refs as the last fetch left them, and asks nothing of a forge.
 */
import type { PlanHomeDrift } from '@overdeck/contracts';

import { hostGitEnv } from '../git/folder-git.js';
import type { ProjectConfig } from '../projects.js';
import { execFileRead } from '../spawn-helper/client.js';
import { COMBINED_REFS, MAX_UNATTENDED_AGE_MS, MAX_UNATTENDED_COMMITS } from './plan-artifact-commit.js';
import { ORDERS_DIR } from './plan-files-combine.js';
import { placeOfRemote, readPlanPushStop } from './plan-push-stopped.js';
import { decideProjectArtifactCommit } from './project-artifact-policy.js';

const GIT_TIMEOUT_MS = 60_000;

/** Null when nothing drifts, and for a project whose planning files stay uncommitted. */
export async function readPlanHomeDrift(planHome: string, project: ProjectConfig, now: number = Date.now()): Promise<Omit<PlanHomeDrift, 'project' | 'name'> | null> {
  const decision = await decideProjectArtifactCommit(planHome, { project });
  if (!decision.commit || !decision.upstream) return null;
  const { branch, upstream } = decision;
  const env = await hostGitEnv(planHome);
  const git = async (args: readonly string[]): Promise<string> => {
    const { stdout } = await execFileRead('git', args, { cwd: planHome, timeout: GIT_TIMEOUT_MS, ...(env ? { env } : {}) });
    return stdout.trim();
  };
  /** The commit dates in `range`, oldest first. */
  const dates = async (range: readonly string[]): Promise<number[]> =>
    (await git(['log', '--no-merges', '--format=%cI', ...range, '--', '.pan/'])).split('\n').filter(Boolean).map((date) => Date.parse(date)).sort((a, b) => a - b);
  const drifts = ([oldest, ...more]: readonly number[]): boolean =>
    oldest !== undefined && (more.length >= MAX_UNATTENDED_COMMITS || now - oldest > MAX_UNATTENDED_AGE_MS);

  if (!drifts(await dates([`${upstream}..HEAD`]))) return null;
  // Now the dearer look: leave out what the upstream has under another sha, and what a combined push sent already.
  const [local, pushed] = (await git(['log', '-1', '--format=%P', `${COMBINED_REFS}${branch}`, '--']).catch(() => '')).split(' ');
  const sent = local && pushed && (await git(['merge-base', '--is-ancestor', pushed, upstream]).then(() => true, () => false)) ? [`^${local}`] : [];
  const range = ['--cherry-pick', '--right-only', `${upstream}...HEAD`, ...sent];
  const waiting = await dates(range);
  if (!drifts(waiting)) return null;
  const files = (await git(['log', '--no-merges', '--format=', '--name-only', ...range, '--', '.pan/'])).split('\n').filter(Boolean);
  const url = await git(['config', '--get', `remote.${upstream.split('/')[0]}.url`]).catch(() => '');
  const stop = await readPlanPushStop(planHome);
  return {
    branch,
    upstream,
    place: placeOfRemote(url),
    commits: waiting.length,
    since: new Date(waiting[0]!).toISOString(),
    onlyOrder: files.every((file) => file.startsWith('.pan/backlog/') || file.startsWith(ORDERS_DIR)),
    why: stop?.why ?? null,
    details: stop?.details ?? null,
  };
}
