/**
 * Site permission decisions applied to a partition (PAN-6044, PRD §5.9, D-7).
 *
 * CDP has no "permission requested" event and `Browser.setPermission` does not survive a
 * relaunch, so decisions are applied with Playwright grants: `applyPartitionPermissions` clears
 * the context's grants, grants `clipboard-write` to every origin (T3-45 baseline), then grants
 * each `allow` (stored rows and session decisions) to its origin. A `block` grants nothing, so
 * the page's original API fails natively. It runs when a partition context opens and after
 * every decision change.
 *
 * Session decisions (answers given with "Remember for this profile" off) live in this module,
 * keyed by profile, until that profile's partition closes, so the permission shim and
 * `BrowserProfiles` read the same answers.
 */
import type {
  BrowserSitePermission,
  BrowserSitePermissionDecision,
  BrowserSitePermissionRow,
} from '@overdeck/contracts';
import type { BrowserContext } from 'playwright-core';

const sessionDecisions = new Map<string, Map<string, BrowserSitePermissionDecision>>();

const decisionKey = (origin: string, permission: BrowserSitePermission) => `${origin}\n${permission}`;

export function sessionDecision(
  profileId: string,
  origin: string,
  permission: BrowserSitePermission,
): BrowserSitePermissionDecision | null {
  return sessionDecisions.get(profileId)?.get(decisionKey(origin, permission)) ?? null;
}

export function setSessionDecision(
  profileId: string,
  origin: string,
  permission: BrowserSitePermission,
  decision: BrowserSitePermissionDecision,
): void {
  let decisions = sessionDecisions.get(profileId);
  if (!decisions) {
    decisions = new Map();
    sessionDecisions.set(profileId, decisions);
  }
  decisions.set(decisionKey(origin, permission), decision);
}

/** Forgets one session decision (a settings write replaces it). */
export function clearSessionDecision(profileId: string, origin: string, permission: BrowserSitePermission): void {
  sessionDecisions.get(profileId)?.delete(decisionKey(origin, permission));
}

/** The profile's partition closed: its session decisions end with it. */
export function clearSessionDecisions(profileId: string): void {
  sessionDecisions.delete(profileId);
}

/** Every profile's session decisions end (engine loss, stop). */
export function clearAllSessionDecisions(): void {
  sessionDecisions.clear();
}

export interface SitePermissionReader {
  readonly listPermissions: (profileId: string) => Promise<BrowserSitePermissionRow[]>;
  readonly getPermission: (
    profileId: string,
    origin: string,
    permission: BrowserSitePermission,
  ) => Promise<BrowserSitePermissionDecision | null>;
}

/** The decision for (profile, origin, permission): a session decision first, then a stored row. */
export async function permissionDecision(
  profileId: string,
  origin: string,
  permission: BrowserSitePermission,
  store: Pick<SitePermissionReader, 'getPermission'>,
): Promise<BrowserSitePermissionDecision | null> {
  return sessionDecision(profileId, origin, permission) ?? (await store.getPermission(profileId, origin, permission));
}

/** Clears the context's grants and grants the baseline plus every allow of the profile. */
export async function applyPartitionPermissions(
  context: Pick<BrowserContext, 'clearPermissions' | 'grantPermissions'>,
  profileId: string,
  store: Pick<SitePermissionReader, 'listPermissions'>,
): Promise<void> {
  const decisions = new Map<string, { origin: string; permission: BrowserSitePermission; decision: BrowserSitePermissionDecision }>();
  for (const row of await store.listPermissions(profileId)) {
    decisions.set(decisionKey(row.origin, row.permission), row);
  }
  for (const [key, decision] of sessionDecisions.get(profileId) ?? []) {
    const [origin, permission] = key.split('\n') as [string, BrowserSitePermission];
    decisions.set(key, { origin, permission, decision });
  }
  await context.clearPermissions();
  await context.grantPermissions(['clipboard-write']);
  for (const { origin, permission, decision } of decisions.values()) {
    if (decision === 'allow') await context.grantPermissions([permission], { origin });
  }
}
