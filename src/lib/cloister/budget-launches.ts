/**
 * Budget reservations of delegated launches (PAN-7866).
 *
 * A delegated launch is a pane launch of role `worker`, `review`, `test`,
 * `ship` or `knowledge`. Launches that belong together (a review and its
 * reviewers) form one group, and a group is reserved in one transaction: every
 * member gets an open row in `budget_launches`, or none does and the refusing
 * scopes get a hold. These rows are never `budget_attempts`: they count toward
 * no `max_retries`, and they never settle the run's work agent.
 *
 * One agent has at most one open row. A launch in the same group reuses it: the
 * part its agent has not spent moves from "in flight" to what the group needs,
 * so a crashed member that holds the last dollars can start again (D-4). A row
 * of an earlier group is settled as `superseded`. A member whose row was
 * reserved but not launched yet, or launched less than `LAUNCH_GRACE_MS` ago,
 * is covered: no limit is evaluated for it, so a group is never refused half
 * way (D-5). Its model still needs a price.
 *
 * This module imports the store and never the reverse (`lint:circular`).
 */
import type { SqliteDatabase } from '../database/driver.js';
import type { AttemptInput, HoldDetail, Refusal } from './factory-limits.js';
import {
  anchorScopes,
  blockingHolds,
  budgetDatabase,
  costSince,
  defaultAgentStatus,
  evaluateLimits,
  evaluateSpend,
  heldUsd,
  inWriteTransaction,
  isModelPriced,
  LAUNCH_GRACE_MS,
  type LaunchScope,
  newId,
  nothingToEnforce,
  pricingFailure,
  refuse,
  refuseHeld,
  type ScopeFailure,
  type StoreDeps,
} from './factory-limits-store.js';

export type DelegatedRole = 'worker' | 'review' | 'test' | 'ship' | 'knowledge';

const DELEGATED_ROLES: ReadonlySet<string> = new Set<DelegatedRole>(['worker', 'review', 'test', 'ship', 'knowledge']);

export function isDelegatedRole(role: string | null | undefined): role is DelegatedRole {
  return typeof role === 'string' && DELEGATED_ROLES.has(role);
}

export interface LaunchMember {
  agentId: string;
  role: DelegatedRole;
  /** The model it will run, checked for a price; absent when it is not known. */
  model?: string;
}

export interface LaunchGroup extends Pick<AttemptInput, 'runKey' | 'issueId' | 'projectKey'> {
  groupId: string;
  /** The launch in words, for the refusal: "the review (5 reviewers)". */
  launch: string;
  /** What the hold calls the launch, when that is not its members' role. */
  launchRole?: string;
  /** The issue workspace. */
  workspace: string;
  members: readonly LaunchMember[];
  /** True when the members start now, false when they are reserved for a launch that follows. */
  launching?: boolean;
}

export type GroupAdmission =
  | { status: 'allowed' }
  | { status: 'reserved'; groupId: string }
  | Refusal;

/** One `budget_launches` row. */
export interface LaunchRow {
  id: string;
  group_id: string;
  run_key: string;
  issue_id: string;
  project_key: string;
  book_key: string | null;
  agent_id: string;
  role: DelegatedRole;
  workspace: string;
  status: 'open' | 'settled';
  estimate_usd: number;
  reserved_at: number;
  launched_at: number | null;
  settled_at: number | null;
  settled_usd: number | null;
  settle_reason: string | null;
  checkpoint_for: number | null;
  checkpoint_at: number | null;
  checkpoint_tries: number;
  checkpoint_error: string | null;
}

/** The agent's open reservation, if it has one. */
export function openLaunchOf(agentId: string, db: SqliteDatabase = budgetDatabase()): LaunchRow | undefined {
  return budgetDatabase(db).prepare("SELECT * FROM budget_launches WHERE agent_id = ? AND status = 'open'").get(agentId) as LaunchRow | undefined;
}

/** Settles one open row at its agent's recorded cost; false when another process already did. */
export function settleLaunch(db: SqliteDatabase, row: LaunchRow, reason: string, now: number): boolean {
  const spent = costSince(db, { kind: 'agent', agentId: row.agent_id }, row.reserved_at);
  return db.prepare("UPDATE budget_launches SET status = 'settled', settled_at = ?, settled_usd = ?, settle_reason = ? WHERE id = ? AND status = 'open'")
    .run(now, spent, reason, row.id).changes > 0;
}

/** Every open reservation, oldest first. */
export function openLaunches(db: SqliteDatabase = budgetDatabase()): LaunchRow[] {
  return budgetDatabase(db).prepare("SELECT * FROM budget_launches WHERE status = 'open' ORDER BY reserved_at, rowid").all() as LaunchRow[];
}

/** The open reservations of one launch group. */
export function openLaunchesOfGroup(groupId: string, db: SqliteDatabase = budgetDatabase()): LaunchRow[] {
  return budgetDatabase(db).prepare("SELECT * FROM budget_launches WHERE group_id = ? AND status = 'open'").all(groupId) as LaunchRow[];
}

/** Reserves every member of the group, or records the holds and reserves none. */
export function reserveLaunchGroup(scopes: readonly LaunchScope[], group: LaunchGroup, estimate: number, now: number, deps: StoreDeps = {}): GroupAdmission {
  const db = budgetDatabase(deps.db);
  const isPriced = deps.isPriced ?? isModelPriced;
  // Resolved before the transaction: a lookup failure must not become a ledger error.
  const unpriced = group.members.find((member) => member.model !== undefined && !isPriced(member.model))?.model;

  return inWriteTransaction(db, (): GroupAdmission => {
    const open = new Map<string, LaunchRow>();
    for (const { agentId } of group.members) {
      const row = openLaunchOf(agentId, db);
      if (row) open.set(agentId, row);
    }
    const reused = [...open.values()].filter((row) => row.group_id === group.groupId);
    const fresh = group.members.filter((member) => open.get(member.agentId)?.group_id !== group.groupId);
    const covered = fresh.length === 0 && reused.every((row) => row.launched_at === null || now - row.launched_at < LAUNCH_GRACE_MS);
    const needed = fresh.length * estimate + reused.reduce((sum, row) => sum + heldUsd(db, row), 0);
    const own: HoldDetail = { launch: group.launch, launchRole: group.launchRole ?? group.members[0]?.role, agentIds: group.members.map((member) => member.agentId), estimate: needed };

    if (!covered) {
      const held = blockingHolds(db, scopes.map((scope) => scope.key));
      if (held.length > 0) return refuseHeld(db, group, held.map((hold) => ({ ...hold, detail: { ...hold.detail, ...own } })), now);
    }

    const evaluated = evaluateLimits(db, scopes);
    if (nothingToEnforce(evaluated)) return { status: 'allowed' };

    const failures: ScopeFailure[] = covered ? [] : evaluateSpend(db, evaluated, {
      estimate: needed,
      isRetry: false,
      now,
      exclude: new Set([...open.values()].map((row) => row.id)),
      delegated: true,
      readStatus: deps.readAgentStatus ?? defaultAgentStatus,
    });
    failures.push(...pricingFailure(db, evaluated, unpriced));
    if (failures.length > 0) {
      return refuse(db, group, failures.map((failure) => ({ ...failure, detail: { ...own, ...failure.detail } })), now);
    }

    const launchedAt = group.launching ? now : null;
    // A launched row that is reserved again starts again soon: the grace covers that launch and holds off the sweep.
    for (const row of reused) {
      if (group.launching || row.launched_at !== null) db.prepare('UPDATE budget_launches SET launched_at = ? WHERE id = ?').run(now, row.id);
    }
    const bookKey = scopes.find((scope) => scope.kind === 'book')?.key ?? null;
    const insert = db.prepare(
      `INSERT INTO budget_launches (id, group_id, run_key, issue_id, project_key, book_key, agent_id, role, workspace, status, estimate_usd, reserved_at, launched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    );
    for (const { agentId, role } of fresh) {
      const earlier = open.get(agentId);
      if (earlier) settleLaunch(db, earlier, 'superseded', now);
      insert.run(newId('l'), group.groupId, group.runKey, group.issueId.toUpperCase(), group.projectKey, bookKey, agentId, role, group.workspace, estimate, now, launchedAt);
    }
    if (!covered) {
      anchorScopes(db, evaluated, now);
      // D-7: what this issue was refused before now fits.
      db.prepare(`UPDATE budget_holds SET resolved_at = ?, resolved_by = 'system:reserved'
        WHERE resolved_at IS NULL AND reason = 'reservation-short' AND issue_id = ? AND json_extract(detail_json, '$.estimate') <= ?`)
        .run(now, group.issueId.toUpperCase(), needed + 1e-9);
    }
    return { status: 'reserved', groupId: group.groupId };
  });
}
