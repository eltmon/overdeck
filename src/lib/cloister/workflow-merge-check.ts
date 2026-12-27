/**
 * PAN-7580: whether GitHub would refuse a merge because of a workflow file.
 *
 * GitHub lets an App without the permission `workflows` merge a pull request
 * that changes a workflow file, as long as the merged file is the one of the
 * branch. When the target branch changed the same file meanwhile, the merge
 * writes a new version of it, and that is refused.
 *
 * Local git answers this for nearly every merge. GitHub is asked only when the
 * merge writes a new version, and then once, for the permissions of today.
 * Whatever cannot be known is no refusal: the merge goes on and GitHub decides.
 */
import { accessSatisfies, permissionsFor } from '../github-app-requirements.js';

const WORKFLOWS = '.github/workflows';

export interface WorkflowMergeCheckInput {
  readonly owner: string;
  readonly repo: string;
  readonly head: string;
  readonly targetBranch: string;
  /** Runs git in the workspace and returns its output. */
  readonly git: (args: string[]) => Promise<string>;
  /** The App's permissions in this repository as GitHub knows them now; null when no App covers it. */
  readonly permissions?: (owner: string, repo: string) => Promise<Readonly<Record<string, string>> | null>;
  readonly log?: (message: string) => void;
}

async function appPermissions(owner: string, repo: string): Promise<Readonly<Record<string, string>> | null> {
  const { refreshRepoInstallationPermissions } = await import('../github-app-installations.js');
  return refreshRepoInstallationPermissions(owner, repo);
}

/** Only files that GitHub runs. Whether it refuses others in that folder is not known, so it decides that itself. */
async function workflowBlobs(git: WorkflowMergeCheckInput['git'], tree: string): Promise<Map<string, string>> {
  const rows = (await git(['ls-tree', '-r', '-z', tree, '--', WORKFLOWS])).split('\0').filter((row) => /\.ya?ml$/.test(row));
  return new Map(rows.map((row) => {
    const [facts = '', path = ''] = row.split('\t');
    return [path, facts.split(' ')[2] ?? ''];
  }));
}

/** The workflow files that the merge would write in a version neither side has. */
async function newVersions({ git, head, targetBranch }: WorkflowMergeCheckInput): Promise<string[]> {
  const target = `origin/${targetBranch}`;
  if ((await git(['diff', '--name-only', `${target}...${head}`, '--', WORKFLOWS])).trim() === '') return [];
  await git(['fetch', 'origin', targetBranch]);
  const merged = (await git(['merge-tree', '--write-tree', target, head])).split('\n')[0]!.trim();
  const [after, ours, theirs] = [await workflowBlobs(git, merged), await workflowBlobs(git, target), await workflowBlobs(git, head)];
  return [...after].filter(([path, blob]) => blob !== ours.get(path) && blob !== theirs.get(path)).map(([path]) => path.slice(WORKFLOWS.length + 1));
}

/** The files GitHub would refuse to write, or null when the merge can go on. Never throws. */
export async function workflowFilesRefused(input: WorkflowMergeCheckInput): Promise<string[] | null> {
  try {
    const files = await newVersions(input);
    if (files.length === 0) return null;
    const granted = await (input.permissions ?? appPermissions)(input.owner, input.repo);
    if (granted === null) return null;
    return permissionsFor('workflow-files').every(({ name, access }) => accessSatisfies(granted[name], access)) ? null : files;
  } catch (error) {
    (input.log ?? console.warn)(`[merge] could not check the workflow files of ${input.owner}/${input.repo} before the merge: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
