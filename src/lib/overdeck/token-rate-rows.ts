/** One `cost_events` row as the top bar's token rate reads it (PAN-7208). */
export interface TokenRateRow {
  id: number;
  /** Epoch ms. */
  ts: number;
  /** The session id: a conversation's tmux session, or an agent's id. */
  agentId: string | null;
  sessionType: string | null;
  provider: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}
