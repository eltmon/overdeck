/**
 * PAN-6944: the host membership facts that finalize hands to the plan lint
 * (`lintPlanMembers` in quality-lint.ts), and the pinned-home check that
 * planning promotion runs before it writes anything.
 *
 * The host record (`issue-members.ts`) is the only authority. A plan's
 * `memberProjects` is checked against it and never used to build it. An
 * unreadable or inconsistent record throws `IncompleteMembershipError`, so
 * callers fail closed.
 */
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  readIssueMembersSync,
  registeredMembersEnabled,
  resolveIssueHome,
  resolveIssueMembers,
} from '../workspace-manager/issue-members.js';
import { homeWorkspacePath } from '../workspace-manager/issue-members.js';
import type { PlanMembershipContext } from './quality-lint.js';
import type { XBriefDocument } from './types.js';

function namesMembers(doc: XBriefDocument | undefined): boolean {
  if (!doc) return true;
  return (doc.plan.memberProjects?.length ?? 0) > 0 || doc.plan.items.some(item => item.repo !== undefined);
}

/**
 * The membership context for `issueId`. For an ordinary issue whose plan names
 * no members or repos this is one `existsSync`; the home is resolved only when
 * the plan needs it.
 */
export function resolvePlanMembershipContext(issueId: string, doc?: XBriefDocument): PlanMembershipContext {
  const flagEnabled = registeredMembersEnabled();
  const record = readIssueMembersSync(issueId);
  if (record && record.members.length > 1) {
    const members = resolveIssueMembers(issueId) ?? [];
    return {
      readyKeys: members.filter(member => member.entry.state === 'ready').map(member => member.key),
      home: record.home,
      recordedMembers: record.members.length,
      flagEnabled,
    };
  }
  let home: string | null = record?.home ?? null;
  if (!home && namesMembers(doc)) {
    try {
      home = resolveIssueHome(issueId).key;
    } catch {
      home = null;
    }
  }
  return { readyKeys: null, home, recordedMembers: record ? record.members.length : null, flagEnabled };
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

/** Throws when a spanning issue would promote into a workspace other than its pinned home workspace. */
export function assertSpanningHomeWorkspace(issueId: string, workspacePath: string): void {
  const record = readIssueMembersSync(issueId);
  if (!record || record.members.length <= 1) return;
  const home = resolveIssueMembers(issueId)?.[0];
  if (!home) return;
  const homeWs = homeWorkspacePath(home.config, issueId);
  if (canonicalPath(homeWs) !== canonicalPath(workspacePath)) {
    throw new Error(`${issueId.toUpperCase()} spans registered projects, so planning promotes into its home workspace ${homeWs}, not ${workspacePath}`);
  }
}
