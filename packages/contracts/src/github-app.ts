/**
 * PAN-6896: the user's GitHub App as the dashboard, the CLI and Needs-you show it.
 *
 * `missing` on the check is what the App's own registration lacks. `missing` on an installation is
 * what the registration has but that account has not accepted yet. No type here carries a key, a
 * webhook secret or a manifest code.
 */

/** From file presence: no App files, only one of id and key, both but not installed, or all three. */
export type GitHubAppSetupState = "none" | "incomplete" | "created" | "connected"

export interface GitHubAppRequirement {
  readonly kind: "permission" | "event"
  readonly name: string
  /** GitHub's own name on its settings page. */
  readonly label: string
  /** null for an event. */
  readonly access: "read" | "write" | null
  readonly tier: "required" | "optional"
  readonly reason: string
  /** The extra permission a picked event asks for, as text: `Actions (read-only)`. Only for an event. */
  readonly alsoAsks?: string
}

/** How a row is named when the user picks it: `issues:write`, or an event's name. */
export function gitHubAppRowId(row: Pick<GitHubAppRequirement, "kind" | "name" | "access">): string {
  return row.kind === "permission" ? `${row.name}:${row.access}` : row.name
}

export interface GitHubAppMissing extends GitHubAppRequirement {
  /** The access GitHub grants today; null when it grants none, and for an event. */
  readonly current: string | null
}

export interface GitHubAppInstallationCheck {
  readonly id: string
  readonly account: string
  readonly missing: readonly GitHubAppMissing[]
  /** Optional rows this installation has not accepted. Information only: never counted, never an item. Absent from an older dashboard. */
  readonly optionalMissing?: readonly GitHubAppMissing[]
  /** The page where the account's owner accepts the change. */
  readonly reviewUrl: string
}

export interface GitHubAppCheck {
  readonly checkedAt: string
  readonly slug: string | null
  readonly permissionsUrl: string | null
  readonly missing: readonly GitHubAppMissing[]
  /** Optional rows the registration has not granted. Information only: never counted, never an item. Absent from an older dashboard. */
  readonly optionalMissing?: readonly GitHubAppMissing[]
  readonly installations: readonly GitHubAppInstallationCheck[]
  readonly error: string | null
}

export interface GitHubAppOwnerChoice {
  readonly kind: "user" | "organization"
  /** null when the user's GitHub login is not known. */
  readonly login: string | null
}

export interface GitHubAppConnectView {
  readonly state: "idle" | "pending" | "succeeded" | "failed"
  /** Only for a viewer that may connect: it holds the one-time state value. */
  readonly startUrl: string | null
  readonly message: string | null
  readonly deleteUrl: string | null
}

export interface GitHubAppView {
  readonly state: GitHubAppSetupState
  readonly slug: string | null
  readonly installUrl: string | null
  readonly canConnect: boolean
  readonly blockedReason: string | null
  readonly owners: readonly GitHubAppOwnerChoice[]
  readonly connect: GitHubAppConnectView
  readonly requirements: readonly GitHubAppRequirement[]
  readonly check: GitHubAppCheck | null
  readonly missingSince: string | null
}

/** What the user reads before they leave for GitHub, in Settings and in the CLI (D-8). */
export const GITHUB_APP_RELAY_NOTICE =
  "GitHub events reach this machine through smee.io, a public relay. smee.io can read what the events contain, also for private repositories. GitHub signs every event, and Overdeck refuses one that is not signed."

/** The registration's missing required rows plus every installation's. Optional rows are never counted. 0 means nothing needs the user. */
export function gitHubAppMissingCount(check: GitHubAppCheck | null): number {
  if (check === null) return 0
  return check.installations.reduce((count, { missing }) => count + missing.length, check.missing.length)
}
