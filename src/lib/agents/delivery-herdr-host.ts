/**
 * What the tmux tier of `deliverAgentMessage` does on a Herdr host (PAN-7053).
 *
 * There, tmux serves only a legacy agent whose tmux session still exists.
 * Without that session the message fails here, naming Herdr's own answer:
 * typing into tmux on a host that may not have it reported `spawn tmux ENOENT`.
 */
import type { TerminalBackendName } from '../terminal-backends/types.js';

/** Why no transport could take a message for this agent. */
async function undeliverableReason(agentId: string): Promise<string> {
  const { probeHerdrAgentLiveness } = await import('../terminal-backends/herdr.js');
  const probe = await probeHerdrAgentLiveness(agentId);
  if (probe.kind === 'indeterminate') return `Herdr, the terminal backend, did not answer (${probe.reason}); check it with \`pan doctor\``;
  if (probe.kind === 'alive') return 'its Herdr pane is running, but none of its message channels accepted the message';
  return 'it is not running; resume it, then send the message again';
}

/** Throws on a Herdr host; returns on a tmux host, where `tmux send-keys` names the missing session itself. */
export async function failMissingTmuxTargetOnHerdr(
  agentId: string,
  caller: string,
  backendName: () => Promise<TerminalBackendName>,
): Promise<void> {
  if ((await backendName()) !== 'herdr') return;
  throw new Error(`MessageDeliveryFailed: not delivered to ${agentId} (${caller}): ${await undeliverableReason(agentId)}`);
}
