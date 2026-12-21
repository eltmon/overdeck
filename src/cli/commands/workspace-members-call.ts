/**
 * PAN-6944: the CLI side of attaching registered member projects. Both
 * `pan workspace create --member-project` and the project-only
 * `pan workspace add-repo <id> --project <key>` send their request to the
 * dashboard's `POST /api/issues/:id/members`, the one authenticated attach
 * door, so the CLI never attaches a member through a second path. The route
 * answers the attach result (members with path, branch and PR target, plus
 * its steps) or `{ error }` with 400, 403 or 409.
 */
import chalk from 'chalk';

import { callDashboard, errorText, isConnectionRefused, isDashboardUnreachable } from './dashboard-call.js';

/** One member as the attach route reports it. */
export interface AttachedMemberReply {
  key: string;
  isHome: boolean;
  path: string;
  branch: string;
  defaultBranch: string | null;
  targetBranch: string | null;
  state: string;
  baseSha?: string;
  note?: string;
}

export interface AttachReply {
  issueId: string;
  home: string;
  dryRun: boolean;
  members: AttachedMemberReply[];
  steps: string[];
}

/** A refusal from the route, or a dashboard that did not answer. */
export class MemberRequestError extends Error {}

/** Send one attach request for `projects` to the dashboard. Throws {@link MemberRequestError} on a refusal. */
export async function requestIssueMembers(
  issueId: string,
  projects: readonly string[],
  intent: 'attach' | 'create',
  dryRun: boolean,
): Promise<AttachReply> {
  const id = issueId.trim().toUpperCase();
  let response: Response;
  try {
    response = await callDashboard(`/api/issues/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: { projects: [...projects], intent, dryRun },
    });
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    const reason = (error as Error).message;
    // A failure after connecting means the dashboard may still be attaching; the attach is safe to repeat.
    if (!isConnectionRefused(error)) {
      throw new MemberRequestError(`The member request for ${id} got no answer (${reason}); the attach may still be running. Re-run pan workspace add-repo ${id} --project <key> to retry it`);
    }
    throw new MemberRequestError(`The dashboard is not reachable (${reason}); member projects attach through the running dashboard (pan up)`);
  }
  if (!response.ok) throw new MemberRequestError(`The dashboard refused the member request (HTTP ${response.status}): ${await errorText(response)}`);
  return await response.json() as AttachReply;
}

/** Print each member's worktree path, branch and PR target, then the route's steps. */
export function printAttachReply(reply: AttachReply): void {
  for (const member of reply.members) {
    console.log(`  ${member.isHome ? 'Home' : 'Member'} ${chalk.green(member.key)}${member.state === 'ready' ? chalk.dim(' (ready)') : ''}`);
    console.log(`    Path:   ${chalk.cyan(member.path)}`);
    console.log(`    Branch: ${member.branch}`);
    console.log(`    Target: ${member.targetBranch ?? '(remote discovery required)'}`);
    if (member.note) console.log(chalk.dim(`    Note:   ${member.note}`));
  }
  for (const step of reply.steps) console.log(chalk.dim(`  ${reply.dryRun ? '[DRY RUN] ' : ''}${step}`));
}
