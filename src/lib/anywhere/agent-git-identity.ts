/**
 * Shell fragment that sets the git author of agent commits on a remote machine
 * to the Overdeck GitHub App bot. Shared by the Fly worktree setup
 * (`anywhere/fly/project.ts`) and the legacy remote workspace path
 * (`remote-workspace.ts`). Leaf module: imports nothing.
 */
export const AGENT_GIT_IDENTITY =
  // git-config-write-ok: runs on a remote Fly machine, not a host repository
  'git config user.email "overdeck-agent[bot]@users.noreply.github.com" && git config user.name "overdeck-agent[bot]"';
