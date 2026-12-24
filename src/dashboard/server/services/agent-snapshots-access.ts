/**
 * The read model's agent rows for code outside an Effect route (PAN-4651
 * D-4651-15): the read model registers a reader when its layer builds, and the
 * fleet Needs-You feed (which also feeds the link heartbeat) reads agents'
 * pending input through it, and "which machine is working on PAN-<n>" their
 * status. Before the read model exists it answers no agents.
 */
import type { AgentSnapshot, ChannelPermissionRequestSnapshot } from '@overdeck/contracts';

export interface AgentPendingRow {
  id: string;
  issueId?: string | null;
  /** The read model's agent status (`running`, `stopped`, …). */
  status?: string;
  pendingInputKinds?: ReadonlyArray<string>;
  /** PAN-7057: when the call behind the agent's permission prompt was asked for. */
  approvalWaitingSince?: string;
}

/** What the read model holds about waiting agents, for the Needs you list (PAN-7283). */
export interface AgentWaitFacts {
  agents: ReadonlyArray<AgentSnapshot>;
  permissions: ReadonlyArray<ChannelPermissionRequestSnapshot>;
}

/** One agent of the Needs-You feed. Here, not in `needs-you-feed.ts`, so the linked-feed cache can name it without an import cycle. */
export interface NeedsYouAgent {
  id: string;
  issueId: string | null;
  pendingInputKinds: string[];
  approvalWaitingSince?: string;
}

let source: (() => Promise<ReadonlyArray<AgentPendingRow>>) | null = null;

export function setAgentSnapshotsSource(next: (() => Promise<ReadonlyArray<AgentPendingRow>>) | null): void {
  source = next;
}

export async function readAgentSnapshots(): Promise<ReadonlyArray<AgentPendingRow>> {
  return source ? source() : [];
}

let waitFacts: (() => AgentWaitFacts) | null = null;

export function setAgentWaitFactsSource(next: (() => AgentWaitFacts) | null): void {
  waitFacts = next;
}

/** Throws before the read model exists: "nobody waits" is not known yet. */
export function readAgentWaitFacts(): AgentWaitFacts {
  if (!waitFacts) throw new Error('the read model is not ready');
  return waitFacts();
}
