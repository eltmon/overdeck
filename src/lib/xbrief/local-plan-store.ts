/**
 * Local plan store (PAN-7128).
 *
 * `<OVERDECK_HOME>/local-plans/<ISSUE>/` holds the approved plan
 * (`spec.xbrief.json`) and item status (`continue.xbrief.json`) of an issue
 * whose project has `push_policy: operator`. It lives outside every
 * repository, so a squash, `reset --hard`, rebase, `git clean` or workspace
 * removal cannot delete item status. The directory's existence is the switch:
 * `continueStatePath()` and plan lookup use the store only when it exists, so
 * ordinary issues pay one `existsSync`. Every path is built from an id that
 * parses as an issue id; an id that does not parse never reaches the disk.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIssueId } from '../issue-id.js';
import { getOverdeckHome } from '../paths.js';

const SPEC_FILENAME = 'spec.xbrief.json';
const CONTINUE_FILENAME = 'continue.xbrief.json';

function storeKey(issueId: string): string | null {
  return parseIssueId(issueId) ? issueId.toUpperCase() : null;
}

function requireStoreKey(issueId: string): string {
  const key = storeKey(issueId);
  if (!key) throw new Error(`PAN-7128: ${JSON.stringify(issueId)} is not an issue id, so it has no local plan store`);
  return key;
}

/** `<OVERDECK_HOME>/local-plans/<ISSUE>`. Throws for an id that does not parse. */
export function localPlanDir(issueId: string): string {
  return join(getOverdeckHome(), 'local-plans', requireStoreKey(issueId));
}

/** True when the store directory exists for the issue; false for an id that does not parse. */
export function hasLocalPlan(issueId: string): boolean {
  const key = storeKey(issueId);
  if (key === null) return false;
  const dir = join(getOverdeckHome(), 'local-plans', key);
  if (!existsSync(dir)) return false;
  // The store is a directory; a stat that finds nothing overrules existsSync. A stat that fails
  // for another reason leaves existsSync's answer.
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return true;
  }
}

export function localPlanSpecPath(issueId: string): string {
  return join(localPlanDir(issueId), SPEC_FILENAME);
}

export function localPlanContinuePath(issueId: string): string {
  return join(localPlanDir(issueId), CONTINUE_FILENAME);
}

/** Writes the approved plan through a temporary file and a rename; creates the directory with mode 0700. */
export function writeLocalPlanSpec(issueId: string, specJson: string): void {
  const dir = localPlanDir(issueId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, SPEC_FILENAME);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, specJson, { encoding: 'utf-8', mode: 0o600 });
  renameSync(temp, target);
}

/** Removes the issue's one store directory. Throws for an id that does not parse. */
export function removeLocalPlan(issueId: string): void {
  rmSync(localPlanDir(issueId), { recursive: true, force: true });
}
