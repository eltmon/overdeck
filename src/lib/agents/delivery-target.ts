/**
 * What a delivery target is: its harness, whether a host process with its own
 * socket serves it, and which terminal backend this host delivers through.
 * Split from `delivery.ts` (PAN-7204), which is the only production caller.
 */
import type { AgentState } from '../agents.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { hostTransportFor } from '../runtimes/host-transport.js';
import type { RuntimeName } from '../runtimes/types.js';
import { selectTerminalBackend } from '../terminal-backends/select.js';

/**
 * `terminal.backend` from config.yaml, for the D10 selection. Read lazily: the
 * delivery door must not pull the config loader into its module graph.
 */
async function loadTerminalBackendConfig(): Promise<{ terminal?: { backend?: 'herdr' | 'tmux' } }> {
  try {
    const { loadConfigSync } = await import('../config-yaml.js');
    return loadConfigSync().config as { terminal?: { backend?: 'herdr' | 'tmux' } };
  } catch {
    return {};
  }
}

/**
 * The target's harness: its agent state, or — for a conversation, which has no
 * agent state — the conversation row (PAN-3921, review of #4104 F4).
 */
export async function targetHarness(agentId: string, state: AgentState | null): Promise<RuntimeName | undefined> {
  if (state?.harness) return state.harness;
  if (!agentId.startsWith('conv-')) return undefined;
  try {
    const { getConversationByTmuxSession } = await import('../overdeck/conversations.js');
    return getConversationByTmuxSession(agentId)?.harness ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Does this agent run behind a host process with its own delivery socket?
 * codex app-server (the default codex transport), ACP/opencode and Prime Agent do;
 * codex in `transport: tui` mode does not.
 */
export async function isHostBackedTarget(harness: RuntimeName | undefined): Promise<boolean> {
  if (hostTransportFor(harness) !== null) return true;
  if (getHarnessBehavior(harness).deliveryKind !== 'codex-exec-resume') return false;
  try {
    const { loadConfigSync } = await import('../config-yaml.js');
    const loaded = loadConfigSync() as { config?: { codex?: { transport?: string } } };
    return loaded.config?.codex?.transport !== 'tui';
  } catch {
    return true;
  }
}

/**
 * Which backend this host delivers through. Resolved once per process: the
 * answer is the host's policy (env, `terminal.backend`, default herdr —
 * PAN-3956), not a property of the message.
 */
let backendSelection: Promise<'herdr' | 'tmux'> | null = null;

export function deliveryBackendName(): Promise<'herdr' | 'tmux'> {
  backendSelection ??= loadTerminalBackendConfig()
    .then((config) => selectTerminalBackend(config))
    .then((selection) => selection.backend)
    .catch(() => 'herdr' as const);
  return backendSelection;
}

/** Tests reset the memoized host selection. */
export function resetDeliveryBackendSelection(): void {
  backendSelection = null;
}
