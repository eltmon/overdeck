/** What the Agents Directory says about a task at an external A2A agent (PAN-8205). Pure. */
import type { DelegationOutcome, DirectoryEntry } from '@overdeck/contracts';

const ENDED: Record<DelegationOutcome, string> = {
  completed: 'Done',
  failed: 'Failed',
  rejected: 'Not accepted',
  canceled: 'Canceled by the agent',
  'needs-input': 'Needs an answer',
  'needs-sign-in': 'Needs your sign-in',
  'not-delivered': 'Not sent',
  'unknown-delivery': 'Not known whether it arrived',
  'timed-out': 'Out of time',
  lost: 'Result lost',
  stopped: 'Stopped',
};

function span(from: string | null, to: number): string {
  const seconds = Math.max(0, Math.floor((to - Date.parse(from ?? '')) / 1000)) || 0;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The state, which a screen reader announces when it changes, and the rest of the line with the running time, which it does not. */
export function delegationParts({ delegation, startedAt }: DirectoryEntry, now: Date): { state: string; rest: string } | null {
  if (!delegation) return null;
  const { agent, outcome, endedAt, unreachableSince } = delegation;
  if (outcome === 'not-delivered') return { state: ENDED[outcome], rest: '' };
  if (outcome !== null) return { state: ENDED[outcome], rest: `${outcome === 'unknown-delivery' ? ',' : ''} after ${span(startedAt, endedAt ? Date.parse(endedAt) : now.getTime())}` };
  if (unreachableSince !== null) return { state: `No connection to ${agent}`, rest: ` for ${span(unreachableSince, now.getTime())}. Overdeck keeps asking.` };
  return { state: `Waiting for ${agent}`, rest: `, ${span(startedAt, now.getTime())}` };
}

/** The whole line; null for every other entry. */
export function delegationLine(entry: DirectoryEntry, now: Date): string | null {
  const parts = delegationParts(entry, now);
  return parts && parts.state + parts.rest;
}
