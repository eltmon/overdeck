/**
 * PAN-4839: this machine's counts for the phone's Live Activity, and the
 * sender that reports them to the overdeck.ai directory.
 *
 * `needsYou` is the size of the one Needs you list as a phone may read it
 * (PAN-7283), so it is the number above this machine's rows in the phone's list.
 * What waits on a linked machine is not counted: that machine reports it (D-8),
 * and the phone lists it under its own heading. `running` counts the agents in the
 * dashboard pill's running set, so the phone and the desktop agree (D-7).
 *
 * The sender runs whenever a phone record exists and the directory is online,
 * independent of the `push` config (D-9). Primary dashboard only: a peer would
 * report the same counts twice.
 */
import { countNeedsYou, isOnOtherMachine, type LiveActivityCounts, type NeedsYouListItem } from '@overdeck/contracts';

import { listActiveRecordsOfKind, PHONE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import { createLiveActivitySender, type LiveActivitySender } from '../../../lib/push/live-activity-sender.js';
import { type AgentPendingRow, readAgentSnapshots } from './agent-snapshots-access.js';
import { currentDirectoryClient } from './directory-client.js';
import { needsYouReader } from './needs-you-access.js';
import { readNeedsYouList } from './needs-you-list.js';
import { needsYouRevision } from './needs-you-state.js';

/** The dashboard pill's running set (AgentPillPopoverRow.tsx:3), so phone and desktop agree (D-7). */
export const RUNNING_AGENT_STATUSES: ReadonlySet<string> = new Set(['running', 'active', 'starting', 'thinking', 'working']);

export interface LiveActivityCountsDeps {
  needsYou: () => Promise<readonly NeedsYouListItem[]>;
  agents: () => Promise<ReadonlyArray<AgentPendingRow>>;
}

const STARTING_S = 120;

const defaultCountsDeps: LiveActivityCountsDeps = {
  // With the current revision: while a page watches, its check has just read the feeds.
  needsYou: async () => {
    const { items, missing } = await readNeedsYouList(needsYouReader({ kind: 'phone', viaChannel: true, scopes: PHONE_TOKEN_SCOPES }), needsYouRevision(), 'background');
    // Right after a start some sources have not answered; the sender then waits for its next tick. Later, what is known is sent.
    if (missing.length > 0 && process.uptime() < STARTING_S) throw new Error(`still reading ${missing.join(', ')}`);
    return items;
  },
  agents: readAgentSnapshots,
};

export async function readLiveActivityCounts(deps: LiveActivityCountsDeps = defaultCountsDeps): Promise<LiveActivityCounts> {
  const [items, agents] = await Promise.all([deps.needsYou(), deps.agents()]);
  return {
    needsYou: countNeedsYou(items.filter((item) => !isOnOtherMachine(item))),
    running: agents.filter((agent) => agent.status !== undefined && RUNNING_AGENT_STATUSES.has(agent.status)).length,
  };
}

/** The directory clientIds of this machine's active phone records; a record without one is skipped. */
export function activityPhoneIds(): string[] {
  return listActiveRecordsOfKind('phone').flatMap((record) => (record.clientId ? [record.clientId] : []));
}

let sender: LiveActivitySender | null = null;

export function startLiveActivityService(): void {
  if (sender !== null) return;
  sender = createLiveActivitySender({ counts: () => readLiveActivityCounts(), phones: activityPhoneIds, directory: currentDirectoryClient });
  sender.start();
}

export function stopLiveActivityService(): void {
  sender?.stop();
  sender = null;
}
