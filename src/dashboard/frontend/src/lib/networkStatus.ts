/** PAN-7396: the state of the network as the server knows it, and the one line the top bar says about it. */
import { useQuery } from '@tanstack/react-query';
import type { NetworkStatus } from '@overdeck/contracts';
import { useNow } from '../hooks/useNow';
import { usePageStatusPolling } from './pageStatusPush';
import { formatClock } from './restartRecoveryCopy';

export const NETWORK_STATUS_QUERY_KEY = ['network-status'] as const;
const GITHUB_HOST = 'api.github.com';
/** Offline, saving data or after a failure, the age of the GitHub data shows from here on. */
export const SHOW_AGE_MS = 5 * 60_000;
/** Longer than most waits between two reads: older data is news by itself, once the next read is late too. */
export const OVERDUE_MS = 35 * 60_000;
/** With nothing but quiet repositories the next read is hours away. So late it is late (PAN-7683). */
export const LATE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

async function fetchNetworkStatus(): Promise<NetworkStatus> {
  const response = await fetch('/api/network/status');
  if (!response.ok) throw new Error(`The network status could not be read (HTTP ${response.status})`);
  const status = (await response.json()) as Partial<NetworkStatus> | null;
  // Every page shows this: an answer of another shape must not take the top bar down.
  if (!status?.dataMode || !Array.isArray(status.outages)) throw new Error('The network status could not be read');
  return status as NetworkStatus;
}

/** Pushed with the other page statuses; asked of the local server once a minute while they are not. */
export function useNetworkStatus(): NetworkStatus | undefined {
  return useQuery({
    queryKey: NETWORK_STATUS_QUERY_KEY,
    queryFn: fetchNetworkStatus,
    ...usePageStatusPolling('network', 60_000),
    retry: false,
  }).data;
}

/** `14:05`, and the day when it is not today. */
export function clock(at: number, now: number): string {
  const date = new Date(at);
  const time = formatClock(date.toISOString());
  return date.toDateString() === new Date(now).toDateString() ? time : `${dayOf(date)}, ${time}`;
}

const dayOf = (date: Date): string => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/**
 * For the top bar, which has no room for both: the time alone for a day, since it
 * names one moment only, and then the day alone. The tooltip says both (PAN-7475).
 */
function shortClock(at: number, now: number): string {
  return now - at < DAY_MS ? formatClock(new Date(at).toISOString()) : dayOf(new Date(at));
}

function age(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min old`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h old` : `${Math.floor(hours / 24)} days old`;
}

export interface NetworkNotice {
  text: string;
  /** The whole story, for the tooltip. */
  detail: string;
}

/** Null while the link is normal and the GitHub data is current. */
export function networkNotice({ dataMode, outages, gitHub }: NetworkStatus, now: number): NetworkNotice | null {
  const offline = outages.find(({ host }) => host === GITHUB_HOST);
  const other = outages.find(({ host }) => host !== GITHUB_HOST);
  const said: string[] = [];
  const detail: string[] = [];

  if (offline) {
    said.push(`Offline since ${shortClock(offline.since, now)}`);
    detail.push(`GitHub has not answered since ${clock(offline.since, now)}. Overdeck asks again by itself.`);
  }
  if (dataMode.low) {
    if (!offline) said.push(`Low data: ${dataMode.reason ?? 'on'}`);
    detail.push(`Overdeck saves data (${dataMode.reason ?? 'on'}): it reads GitHub less often and sends no other background requests.`);
  }
  if (other) {
    if (said.length === 0) said.push(`${other.host} not reachable since ${shortClock(other.since, now)}`);
    detail.push(...outages.filter(({ host }) => host !== GITHUB_HOST).map(({ host, since }) => `${host} has not answered since ${clock(since, now)}.`));
  }

  if (gitHub) {
    const failed = offline !== undefined || gitHub.failure !== null;
    const { lastPulseAt, nextPulseAt, savedAt } = gitHub;
    const isLate = nextPulseAt !== null && now - nextPulseAt >= LATE_MS;
    if (lastPulseAt === null) {
      if (failed) {
        said.push(savedAt === undefined ? 'GitHub data from before the start' : `GitHub data ${age(now - savedAt)}`);
        detail.push(`GitHub has not been read since Overdeck started. What you see was ${savedAt === undefined ? 'saved before that' : `last confirmed at ${clock(savedAt, now)}`} and can be out of date.`);
      }
    } else if (failed || dataMode.low ? now - lastPulseAt >= SHOW_AGE_MS : now - lastPulseAt >= OVERDUE_MS && isLate) {
      // While data is saved it is read less often on purpose, so its age is news only when the next read is late.
      if (failed || isLate) said.push(`GitHub data ${age(now - lastPulseAt)}`);
      detail.push(`GitHub was last read at ${clock(lastPulseAt, now)}.`);
    }
    if (gitHub.failure && !offline && said.length > 0) detail.push(`The last read failed: ${gitHub.failure.reason}.`);
  }
  return said.length === 0 ? null : { text: said.join(' · '), detail: detail.join(' ') };
}

/** The notice as of now. The clock only ages the text; it asks nobody. */
export function useNetworkNotice(): NetworkNotice | null {
  const status = useNetworkStatus();
  const now = useNow().getTime();
  return status ? networkNotice(status, now) : null;
}
