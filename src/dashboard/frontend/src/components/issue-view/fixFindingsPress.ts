/**
 * PAN-8026 — "Tell the agent to fix them" was pressed. The state changes only when the review runs again, so until
 * then the band says that the message was sent, and a second press sends nothing.
 *
 * UI state only: in memory, never persisted, never pipeline state.
 */
import { create } from 'zustand';

interface Press {
  /** How many reviews the issue had: findings of a later review are a new press. */
  round: number;
  arrived: boolean;
}

export const useFixFindingsPresses = create<{ byAgent: Record<string, Press> }>(() => ({ byAgent: {} }));

/** Sends once for each round of findings. `send` answers whether the agent got the message; it may be pressed again when not. */
export async function pressFixFindings(agentId: string, round: number, send: () => Promise<boolean>): Promise<void> {
  if (useFixFindingsPresses.getState().byAgent[agentId]?.round === round) return;
  useFixFindingsPresses.setState(({ byAgent }) => ({ byAgent: { ...byAgent, [agentId]: { round, arrived: false } } }));
  if (await send().catch(() => false)) {
    // The state may have moved on while the message was on its way; then there is nothing left to say.
    useFixFindingsPresses.setState((state) => (state.byAgent[agentId] ? { byAgent: { ...state.byAgent, [agentId]: { round, arrived: true } } } : state));
  } else forgetFixFindings(agentId);
}

export function forgetFixFindings(agentId: string): void {
  useFixFindingsPresses.setState((state) => {
    if (!state.byAgent[agentId]) return state;
    const { [agentId]: _, ...byAgent } = state.byAgent;
    return { byAgent };
  });
}
