/**
 * Launch-time admission for `spawnRun` (PAN-6944). Every agent launch ends in
 * `spawnRun`, which calls `assertSpawnAdmitted` first, so a check added here
 * covers every entry point (CLI, dashboard route, webhook, Deacon, reactive
 * spawns). Keep new launch checks in this module, never in `spawn.ts`, which
 * has no file-size headroom.
 *
 * Today it refuses Overdeck review and test agents on a Deft issue
 * (`assertRoleRunsOnPipeline`). Each check throws to refuse the launch.
 */
import { assertRoleRunsOnPipeline } from '../deft/role-refusal.js';
import type { Role } from './role.js';

export async function assertSpawnAdmitted(issueId: string, role: Role): Promise<void> {
  await assertRoleRunsOnPipeline(issueId, role);
}
