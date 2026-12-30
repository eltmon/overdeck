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
 * first (`assertIssueOurs`, PAN-7850), and so is every role for a ticket that is
 * kept apart from the code (PAN-8020). Each check throws to refuse the launch.
 */
import { assertRoleRunsOnPipeline } from '../deft/role-refusal.js';
import { assertIssueOurs as assertOurs } from '../projects/responsible.js';
import { assertTicketNotHeld } from '../projects/separate-tickets-hold.js';
import type { Role } from './role.js';

export function assertIssueOurs(issueId: string, role: Role): void {
  assertTicketNotHeld(issueId);
  assertOurs(issueId, role);
}

export async function assertSpawnAdmitted(issueId: string, role: Role): Promise<void> {
  assertIssueOurs(issueId, role);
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
