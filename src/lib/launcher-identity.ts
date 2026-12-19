/**
 * Who a generated launcher runs as (PAN-6869).
 *
 * `generateLauncherScript` installs the agent `git` and `gh` shims only for a
 * launcher that carries an agent id. An omitted id used to drop them silently,
 * so `LauncherConfig.overdeckEnv` is required and has two shapes: an agent id,
 * or a stated reason for launching without one.
 */
interface LauncherIssueEnv {
  issueId?: string;
  sessionType?: string;
}

export type LauncherIdentity = LauncherIssueEnv & (
  | { agentId: string; noAgentShims?: undefined }
  /** Why this launcher has no agent id, and so no agent shims. Never written to the script. */
  | { agentId?: undefined; noAgentShims: string }
);
