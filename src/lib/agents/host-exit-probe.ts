/** How long a pane must read as gone, without a break, before a readiness wait reports an exit. */
export const HOST_EXIT_CONFIRM_MS = 10_000;

/**
 * PAN-3917: existence must come from the selected terminal backend. On a
 * Herdr host a codex/ACP agent is pane-bound (no tmux session), so the tmux
 * probe declared it "exited before readiness" while its host was starting.
 * A probe that could not tell (a Herdr socket timeout) is not an exit.
 */
export async function agentPaneNotGone(agentId: string): Promise<boolean> {
  const { probeAgentPane } = await import('../terminal-backends/agent-pane-io.js');
  return (await probeAgentPane(agentId)) !== 'gone';
}

/**
 * Has the host's pane exited? (PAN-7018)
 *
 * Herdr types the launcher into a new shell, and a pane whose only foreground
 * process is its shell reads as gone. So a launch reads gone until the launcher
 * starts, and it can read present first: while the shell runs its rc files,
 * their child processes count as foreground, then the shell is back at its
 * prompt for a moment. One gone answer, even after a present one, is therefore
 * no exit; only an unbroken HOST_EXIT_CONFIRM_MS of them is.
 */
export function createExitProbe(
  agentId: string,
  sessionExists: (agentId: string) => Promise<boolean>,
  now: () => number,
): () => Promise<boolean> {
  let goneSince: number | null = null;
  return async () => {
    if (await sessionExists(agentId)) {
      goneSince = null;
      return false;
    }
    goneSince ??= now();
    return now() - goneSince >= HOST_EXIT_CONFIRM_MS;
  };
}
