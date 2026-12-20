/**
 * The one list of permissions and webhook events the user's GitHub App needs (PAN-6896, D-1).
 *
 * The App manifest, the App check, `pan doctor`, Settings, the delegation check, the merge check,
 * the GitHub state store and the docs test all read it. A required row is in the manifest and is
 * checked. An optional row is only documented, because only some users need it (D-2).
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
    reason: 'GitHub requires it for every App, and Overdeck uses it to check what access a commenter has.',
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
    access: 'write',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck posts its verification result as a check and reads your CI results.',
  },
  {
    name: 'statuses',
    label: 'Commit statuses',
    access: 'write',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck posts commit statuses and reads the ones other tools post.',
  },
  {
    name: 'issues',
    label: 'Issues',
    access: 'write',
    tier: 'required',
    features: ['issues', 'delegation'],
    reason: 'Overdeck reads your issues, comments on them and files follow-up issues.',
  },
  {
    name: 'actions',
    label: 'Actions',
    access: 'read',
    tier: 'required',
    features: ['state-store'],
    reason: 'GitHub sends workflow run events only to an App that can read Actions.',
  },
  {
    name: 'workflows',
    label: 'Workflows',
    access: 'write',
    tier: 'optional',
    features: ['workflow-files'],
    reason: 'Agents can push commits that change files in .github/workflows.',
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
    reason: 'Overdeck sees at once when a pull request opens, changes, merges or closes.',
  },
  {
    name: 'pull_request_review',
    label: 'Pull request review',
    permission: 'pull_requests',
    tier: 'required',
    features: ['reviews', 'state-store'],
    reason: 'Overdeck sees at once when someone approves a pull request or asks for changes.',
  },
  {
    name: 'pull_request_review_comment',
    label: 'Pull request review comment',
    permission: 'pull_requests',
    tier: 'required',
    features: ['reviews'],
    reason: 'Comments on a line of code reach the agent that works on the pull request.',
  },
  {
    name: 'pull_request_review_thread',
    label: 'Pull request review thread',
    permission: 'pull_requests',
    tier: 'required',
    features: ['reviews'],
    reason: 'Overdeck sees when a review conversation is resolved or opened again.',
  },
  {
    name: 'check_run',
    label: 'Check run',
    permission: 'checks',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck sees the result of each CI check when it finishes.',
  },
  {
    name: 'check_suite',
    label: 'Check suite',
    permission: 'checks',
    tier: 'required',
    features: ['verification', 'state-store'],
    reason: 'Overdeck sees when all the checks of a commit have finished.',
  },
  {
    name: 'status',
    label: 'Status',
    permission: 'statuses',
    tier: 'required',
    features: ['state-store'],
    reason: 'Overdeck sees results from CI tools that post commit statuses.',
  },
  {
    name: 'workflow_run',
    label: 'Workflow run',
    permission: 'actions',
    tier: 'required',
    features: ['state-store'],
    reason: 'Overdeck sees when a GitHub Actions workflow starts and finishes.',
  },
  {
    name: 'push',
    label: 'Push',
    permission: 'contents',
    tier: 'required',
    features: ['state-store'],
    reason: 'Overdeck sees new commits on your branches without asking GitHub again and again.',
  },
  {
    name: 'issues',
    label: 'Issues',
    permission: 'issues',
    tier: 'required',
    features: ['issues', 'delegation', 'state-store'],
    reason: 'New and changed issues appear at once, and you can delegate an issue from GitHub.',
  },
  {
    name: 'issue_comment',
    label: 'Issue comment',
    permission: 'issues',
    tier: 'required',
    features: ['delegation', 'reviews'],
    reason: 'You can delegate work in a comment, and comments on a pull request reach its agent.',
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
