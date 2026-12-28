/**
 * Removes the ids of deleted accounts from the rows that stay after a deletion (PAN-7698).
 *
 * One set-based sweep, not statements per account: every id that is not a live account (a users row with
 * deleted_at NULL) counts as deleted, so it also covers accounts deleted before this existed and races.
 * deletion.ts runs it at the start of each job pass, maintenance.ts once an hour. It must not run inside
 * removeAccountFromOrgs, whose batch finds the teams just left through the account id. blocked_accounts
 * and deletion_jobs are not touched.
 */
import type { RequestContext } from './env.ts';

/** Stands where the id of a deleted account or its device was. Never equal to a real id (those are UUIDs). */
export const DELETED_ACCOUNT_ID = 'deleted-account';

const LIVE_USER_IDS = 'SELECT user_id FROM users WHERE deleted_at IS NULL';
const LIVE_GITHUB_IDS = 'SELECT github_id FROM users WHERE deleted_at IS NULL';
const DISSOLVED_ORG_IDS = 'SELECT org_id FROM orgs WHERE dissolved_at IS NOT NULL';

/** Every column of a kept row that holds an account id. */
const ACCOUNT_ID_COLUMNS = [
  ['org_events', 'actor_id'],
  ['org_events', 'subject_id'],
  ['orgs', 'created_by'],
  ['org_projects', 'registered_by'],
  ['org_invitations', 'created_by'],
] as const;

export async function forgetDeletedAccounts(rc: Pick<RequestContext, 'env' | 'deps'>): Promise<void> {
  const db = rc.env.DB;
  await db.batch([
    // A team without members: every reader already answers org_not_found, so it goes whole. Children first (foreign keys).
    ...['org_access', 'org_members', 'org_projects', 'org_invitations', 'org_events'].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE org_id IN (${DISSOLVED_ORG_IDS})`),
    ),
    db.prepare('DELETE FROM orgs WHERE dissolved_at IS NOT NULL'),
    // An invitation addressed to or accepted by a deleted account holds its GitHub id or its account id.
    db.prepare(
      `DELETE FROM org_invitations WHERE invitee_github_id NOT IN (${LIVE_GITHUB_IDS}) OR (accepted_by IS NOT NULL AND accepted_by NOT IN (${LIVE_USER_IDS}))`,
    ),
    // The first condition keeps the hourly run from writing the same rows again; a NULL subject_id stays NULL.
    ...ACCOUNT_ID_COLUMNS.map(([table, column]) =>
      db.prepare(`UPDATE ${table} SET ${column} = ?1 WHERE ${column} <> ?1 AND ${column} NOT IN (${LIVE_USER_IDS})`).bind(DELETED_ACCOUNT_ID),
    ),
    // The label stays, so it is never allocated again. Rows released long ago hold the ids too.
    db
      .prepare(
        `UPDATE mcp_hostnames SET released_at = COALESCE(released_at, ?2), user_id = ?1, device_id = ?1 WHERE user_id <> ?1 AND user_id NOT IN (${LIVE_USER_IDS})`,
      )
      .bind(DELETED_ACCOUNT_ID, rc.deps.now()),
  ]);
}
