/**
 * The one list of permissions and webhook events the user's GitHub App needs (PAN-6896, PAN-6917).
 *
 * The App manifest, the App check, `pan doctor`, Settings, the delegation check, the merge check,
 * the GitHub state store and the docs test all read it. A required row has no other path in the
 * code: without it something stops working, the manifest asks for it, and a missing one raises the
 * Needs you item. An optional row is one Overdeck falls back for, or that only one extra feature
 * needs: it is off unless the user picks it, and a missing one never raises an item (PAN-6917 D-1).
 *
 * `checks` and `issues` each have a required read row and an optional write row (PAN-6917 D-1):
 * a permission's row id is its name plus its access level, not its name alone.
 *
 * Pure data and pure functions: it imports nothing. Each `reason` is one plain sentence that
 * `configuration/github-app.mdx` repeats word for word.
 */

export type AccessLevel = 'read' | 'write';
export type RequirementTier = 'required' | 'optional';
export type GitHubAppFeature =
  | 'agents'
  | 'merge'
  | 'reviews'
  | 'verification'
  | 'issues'
  | 'delegation'
  | 'state-store'
  | 'workflow-files'
  | 'releases';

export interface PermissionRequirement {
  /** GitHub's API name, as in `default_permissions`. */
  name: string;
  /** GitHub's own name on its settings page. */
  label: string;
  access: AccessLevel;
  tier: RequirementTier;
  features: readonly GitHubAppFeature[];
  reason: string;
}

export interface EventRequirement {
  /** GitHub's API name, as in `default_events`. */
  name: string;
  /** GitHub's own name on its settings page. */
  label: string;
  /** The permission GitHub requires before an App can subscribe to the event. */
  permission: string;
  tier: RequirementTier;
  features: readonly GitHubAppFeature[];
  reason: string;
}

export const GITHUB_APP_PERMISSIONS: readonly PermissionRequirement[] = [
  {
    name: 'metadata',
    label: 'Metadata',
    access: 'read',
    tier: 'required',
    features: ['agents'],
    reason: 'Overdeck reads basic facts about a repository, such as what access a commenter has.',
  },
  {
    name: 'pull_requests',
    label: 'Pull requests',
    access: 'write',
    tier: 'required',
    features: ['merge', 'reviews', 'state-store'],
    reason: 'Overdeck reads pull requests, posts its reviews on them and merges them.',
  },
  {
    name: 'contents',
    label: 'Contents',
    access: 'write',
    tier: 'required',
    features: ['agents', 'merge'],
    reason: 'Agents push their branches, and Overdeck merges approved pull requests.',
  },
  {
    name: 'checks',
    label: 'Checks',
    access: 'read',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck reads your CI results before it merges.',
  },
  {
    name: 'statuses',
    label: 'Commit statuses',
    access: 'write',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck reads the commit statuses of your CI tools and posts its own, which branch protection can require.',
  },
  {
    name: 'issues',
    label: 'Issues',
    access: 'read',
    tier: 'required',
    features: ['issues'],
    reason: 'Overdeck reads your issues, their labels and whether they are closed.',
  },
  {
    name: 'checks',
    label: 'Checks',
    access: 'write',
    tier: 'optional',
    features: ['verification'],
    reason: 'Overdeck also shows its verification result on the pull request; without it you see the result only in Overdeck.',
  },
  {
    name: 'issues',
    label: 'Issues',
    access: 'write',
    tier: 'optional',
    features: ['issues', 'delegation'],
    reason: 'Overdeck can file follow-up issues, answer an issue you delegate from GitHub and put 👀 and 👍 on your request; any process that can read the App\'s token can then also change issues and their labels as the App\'s bot.',
  },
  // Judged again in PAN-7396, now that the state reader serves (D-12). It reads the CI runs of the
  // tracked branch as the App wherever the App is installed, and does not try `gh` when that is
  // refused; a public repository needs no permission for it. So without this row the CI verdict of a
  // private repository's branch stays unknown (`pan ci wait`). Everything else that reads runs uses `gh`.
  {
    name: 'actions',
    label: 'Actions',
    access: 'read',
    tier: 'optional',
    features: ['state-store'],
    reason: 'Overdeck reads the CI runs of a private repository as the App; without it, pan ci wait cannot say whether CI passed on its main branch.',
  },
  {
    name: 'workflows',
    label: 'Workflows',
    access: 'write',
    tier: 'optional',
    features: ['workflow-files'],
    reason: 'Agents can push commits that change files in .github/workflows, and Overdeck can merge a pull request whose workflow file main has changed too; without it an agent first merges main, or you merge on GitHub.',
  },
  {
    name: 'deployments',
    label: 'Deployments',
    access: 'read',
    tier: 'optional',
    features: ['releases'],
    reason: 'Overdeck can follow your deployments when you use pan rollout.',
  },
];

export const GITHUB_APP_EVENTS: readonly EventRequirement[] = [
  {
    name: 'pull_request',
    label: 'Pull request',
    permission: 'pull_requests',
    tier: 'required',
    features: ['reviews', 'state-store'],
    reason: 'Overdeck reviews a pull request you open by hand and finishes the issue when you merge on GitHub.',
  },
  {
    name: 'pull_request_review',
    label: 'Pull request review',
    permission: 'pull_requests',
    tier: 'required',
    features: ['reviews', 'state-store'],
    reason: 'Overdeck sees a review at once and sends the findings of CodeRabbit to the agent.',
  },
  {
    name: 'pull_request_review_comment',
    label: 'Pull request review comment',
    permission: 'pull_requests',
    tier: 'optional',
    features: ['reviews'],
    reason: 'The pull request tab shows a comment on a line of code at once instead of when you next open or return to the page.',
  },
  {
    name: 'pull_request_review_thread',
    label: 'Pull request review thread',
    permission: 'pull_requests',
    tier: 'optional',
    features: ['reviews'],
    reason: 'The pull request tab shows at once that a review conversation was resolved, instead of when you next open or return to the page.',
  },
  {
    name: 'check_run',
    label: 'Check run',
    permission: 'checks',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck sends a failed CI check to the agent that works on the pull request.',
  },
  {
    name: 'check_suite',
    label: 'Check suite',
    permission: 'checks',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck sees when the checks of a commit have finished, and when a workflow fails before any check starts.',
  },
  {
    name: 'status',
    label: 'Status',
    permission: 'statuses',
    tier: 'required',
    features: ['state-store'],
    reason: 'Overdeck sends a failure from a CI tool that posts commit statuses to the agent.',
  },
  // GitHub subscribed an App with no Actions permission to this event and sent it, on 2026-12-19,
  // although GitHub's own docs name Actions as the permission `workflow_run` needs (D-4, D-12).
  {
    name: 'workflow_run',
    label: 'Workflow run',
    permission: 'actions',
    tier: 'optional',
    features: ['state-store'],
    reason: 'Overdeck knows at once which workflow a CI run belongs to; without it Overdeck asks GitHub within a minute.',
  },
  {
    name: 'push',
    label: 'Push',
    permission: 'contents',
    tier: 'optional',
    features: ['state-store'],
    reason: 'Overdeck sees a new commit on the default branch at once; without it Overdeck sees it when its first check starts.',
  },
  {
    name: 'issues',
    label: 'Issues',
    permission: 'issues',
    tier: 'optional',
    features: ['issues', 'delegation', 'state-store'],
    reason: 'New and changed issues appear at once instead of at the next check of the repository, which can be 15 minutes to 6 hours away, and you can delegate an issue from GitHub.',
  },
  {
    name: 'issue_comment',
    label: 'Issue comment',
    permission: 'issues',
    tier: 'optional',
    features: ['delegation', 'reviews'],
    reason: 'You can delegate work in a comment, and the pull request tab shows a new comment at once.',
  },
  {
    name: 'deployment_status',
    label: 'Deployment status',
    permission: 'deployments',
    tier: 'optional',
    features: ['releases'],
    reason: 'A running pan rollout learns at once when a deployment succeeds or fails.',
  },
];

/** GitHub's page naming the permission behind each webhook event's `permission` column. */
export const GITHUB_EVENT_DOCS_URL = 'https://docs.github.com/en/webhooks/webhook-events-and-payloads';
/** GitHub's page naming the access level each REST endpoint needs. */
export const GITHUB_PERMISSION_DOCS_URL = 'https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps';

/** The optional permission an event brings along, because GitHub documents it and no required row covers it (D-4). */
export function extraPermissionOf(event: EventRequirement): PermissionRequirement | null {
  const rows = GITHUB_APP_PERMISSIONS.filter(({ name }) => name === event.permission);
  return rows.some(({ tier }) => tier === 'required') ? null : rows[0] ?? null;
}

const ACCESS_RANK: ReadonlyMap<string, number> = new Map([['read', 1], ['write', 2], ['admin', 3]]);

/** True when `granted` is at least `needed`: admin, then write, then read. */
export function accessSatisfies(granted: string | undefined, needed: AccessLevel): boolean {
  return (ACCESS_RANK.get(granted ?? '') ?? 0) >= ACCESS_RANK.get(needed)!;
}

/** The permissions a feature uses, in list order. Optional rows are included. */
export function permissionsFor(feature: GitHubAppFeature): PermissionRequirement[] {
  return GITHUB_APP_PERMISSIONS.filter((permission) => permission.features.includes(feature));
}

/** The events a feature uses, in list order. Optional rows are included. */
export function eventsFor(feature: GitHubAppFeature): EventRequirement[] {
  return GITHUB_APP_EVENTS.filter((event) => event.features.includes(feature));
}
