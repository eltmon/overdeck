import { listProjectsAsync } from '../projects.js';
import { findContainingProjectAsync } from '../projects/path-containment.js';
import { isInsideGitWorkTree } from './conversation-runtime.js';

/** A Git working tree, or a polyrepo folder: its top has no Git, but its repos below open pull requests. */
async function canOpenPullRequest(cwd: string): Promise<boolean> {
  if (await isInsideGitWorkTree(cwd)) return true;
  const projects = Object.fromEntries((await listProjectsAsync()).map(({ key, config }) => [key, config]));
  const project = await findContainingProjectAsync(projects, cwd);
  return project?.[1].workspace?.type === 'polyrepo';
}

/**
 * PAN-7222: a pull request on another branch gets no review, so every handoff names the rule.
 * A slash command would take it as arguments. PAN-7976: a folder where no pull request can come from gets no note.
 */
export async function withHandoffBranchRule(text: string, cwd: string): Promise<string> {
  if (text.trimStart().startsWith('/') || !(await canOpenPullRequest(cwd))) return text;
  return `${text}\n\n**Note from Overdeck:** if you open a pull request, use the branch \`feature/<issue>\` of an open issue (\`feature/pan-123\`), or \`feature/<issue>-<anything>\` for a follow-up of it. Overdeck does not review a pull request on any other branch.`;
}
