/** What the Agents Directory says about a task at an external A2A agent (PAN-8205). Pure. */
import type { DelegationOutcome, DirectoryEntry } from '@overdeck/contracts';

const ENDED: Record<DelegationOutcome, string> = {
  completed: 'Done',
  failed: 'Failed',
  rejected: 'Not accepted',
  canceled: 'Canceled by the agent',
  'needs-input': 'Needs an answer',
  'not-delivered': 'Not sent',
  'unknown-delivery': 'Not known whether it arrived,',
  'timed-out': 'Out of time',
  lost: 'Result lost',
  stopped: 'Stopped',
};

function span(from: string | null, to: number): string {
  const seconds = Math.max(0, Math.floor((to - Date.parse(from ?? '')) / 1000)) || 0;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The outcome and the elapsed time in one line; null for every other entry. */
export function delegationLine({ delegation, startedAt }: DirectoryEntry, now: Date): string | null {
  if (!delegation) return null;
  const { agent, outcome, endedAt, unreachableSince } = delegation;
  if (outcome !== null) return `${ENDED[outcome]} after ${span(startedAt, endedAt ? Date.parse(endedAt) : now.getTime())}`;
  if (unreachableSince !== null) return `No connection to ${agent} for ${span(unreachableSince, now.getTime())}. Overdeck keeps asking.`;
  return `Waiting for ${agent}, ${span(startedAt, now.getTime())}`;
}
