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
 * Each check throws to refuse the launch.
 */
import { assertRoleRunsOnPipeline } from '../deft/role-refusal.js';
import type { Role } from './role.js';

export async function assertSpawnAdmitted(issueId: string, role: Role): Promise<void> {
  await assertRoleRunsOnPipeline(issueId, role);
  if (role === 'plan' || role === 'work') {
    // Loaded lazily: the book read pulls the order-book and forge modules into spawn's graph otherwise.
    const { assertBookStartAllowed } = await import('../orders/release-prereqs.js');
    await assertBookStartAllowed(issueId, { role });
  }
}
