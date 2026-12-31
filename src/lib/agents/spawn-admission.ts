/**
 * Launch-time admission for `spawnRun` (PAN-6944). Every agent launch ends in
 * `spawnRun`, which calls `assertSpawnAdmitted` first, so a check added here
 * covers every entry point (CLI, dashboard route, webhook, Deacon, reactive
 * spawns). Keep new launch checks in this module, never in `spawn.ts`, which
 * has no file-size headroom.
 *
 * It refuses Overdeck review and test agents on a Deft issue
 * (`assertRoleRunsOnPipeline`), then a plan or work agent for an issue whose
 * order book does not release it yet (`assertBookStartAllowed`: an unmet
 * prerequisite or release wait on the book item, or a paused book). A release
 * wait on an xBRIEF task is not a book wait, so it never refuses planning.
 * A plan or work agent is also refused while a member project of the issue is
 * still `preparing` (`assertMembersReady`), naming the unfinished member.
 * An issue that another dashboard on this machine is responsible for is refused
 * first (`assertIssueOurs`, PAN-7850), and so is a private ticket whose
 * workspace is older than `issues_repo` (PAN-8020). Each check throws to refuse the launch.
 * A work or strike agent for a project whose folder is no Git repository is
 * refused with the text of `plainFolderBuildRefusal` (PAN-8091); other roles
 * can be useful there and pass.
 */
import { assertRoleRunsOnPipeline } from '../deft/role-refusal.js';
import { plainFolderBuildRefusal } from '../projects/plain-folder.js';
import { assertIssueOurs } from '../projects/responsible.js';
import type { Role } from './role.js';

export { assertIssueOurs };

export async function assertSpawnAdmitted(issueId: string, role: Role): Promise<void> {
  assertIssueOurs(issueId, role);
  if (role === 'work' || role === 'strike') {
    const plainFolder = plainFolderBuildRefusal(issueId);
    if (plainFolder) throw new Error(plainFolder);
  }
  await assertRoleRunsOnPipeline(issueId, role);
  if (role === 'plan' || role === 'work') {
    await assertMembersReady(issueId, role);
    // Loaded lazily: the book read pulls the order-book and forge modules into spawn's graph otherwise.
    const { assertBookStartAllowed } = await import('../orders/release-prereqs.js');
    await assertBookStartAllowed(issueId, { role });
  }
}

/**
 * PAN-6944: refuse while the host membership record holds a member left
 * `preparing` by an unfinished attach. An issue with no record passes after one
 * file check. An unreadable record throws `IncompleteMembershipError` (fail closed).
 */
export async function assertMembersReady(issueId: string, role: Role): Promise<void> {
  const { readIssueMembersSync } = await import('../workspace-manager/issue-members.js');
  const id = issueId.trim().toUpperCase();
  const preparing = readIssueMembersSync(id)?.members.filter((member) => member.state === 'preparing').map((member) => member.key) ?? [];
  if (preparing.length === 0) return;
  throw new Error(
    `Cannot launch the ${role} agent for ${id}: ${preparing.length > 1 ? `member projects ${preparing.join(', ')} are` : `member project ${preparing[0]} is`} still preparing. `
    + `Finish the attach first (pan workspace add-repo ${id} --project ${preparing[0]}), then start again.`,
  );
}
