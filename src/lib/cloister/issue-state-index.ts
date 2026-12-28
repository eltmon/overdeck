/**
 * PAN-7396: what the dashboard knows about the state of issues, without asking a tracker.
 *
 * The issue service in the dashboard holds the polled rows. It registers its
 * reader here; the Deacon and the CLI ask it over localhost, many issues in one
 * request. The answer selects candidates only. Whoever stops, deletes or closes
 * something asks the tracker first (`readLiveTrackerIssueState`).
 *
 * `null` from {@link readIssueStates}: the dashboard does not answer, so nothing
 * is known about any issue. Nobody then asks a tracker issue by issue instead.
 */
import { dashboardAuthHeaders } from '../dashboard-client/agent-credential.js';
import { withRequestLimit } from '../time-limit.js';
import { internalDashboardOrigin } from './deacon-event-client.js';

export type KnownIssueState = 'open' | 'closed' | 'unknown';
export type IssueStates = ReadonlyMap<string, KnownIssueState>;
/** `heldOnly`: an issue that is not held stays unknown. Otherwise it may be read from its tracker for the next question. */
export interface IssueStatesOptions { heldOnly?: boolean }
export type IssueStatesReader = (issueIds: readonly string[], options: IssueStatesOptions) => IssueStates | Promise<IssueStates>;

export const ISSUE_STATES_PER_REQUEST = 200;
const REQUEST_LIMIT_MS = 5_000;

let localReader: IssueStatesReader | null = null;

/** The dashboard's own reader. Returns the function that takes it back. */
export function setIssueStatesReader(reader: IssueStatesReader): () => void {
  localReader = reader;
  return () => { if (localReader === reader) localReader = null; };
}

/** PAN-7711: what the dashboard holds about one issue. `closedAt` is null for an open issue. */
export interface HeldIssue { title: string | null; closedAt: string | null }
type HeldIssueReader = (issueId: string) => HeldIssue | null;
let localHeldIssueReader: HeldIssueReader | null = null;

/** The dashboard's own reader of the issues it holds. Returns the function that takes it back. */
export function setHeldIssueReader(reader: HeldIssueReader): () => void {
  localHeldIssueReader = reader;
  return () => { if (localHeldIssueReader === reader) localHeldIssueReader = null; };
}

/** The held title and close time of an issue. Null outside the dashboard, and for an issue it does not hold. */
export function readHeldIssue(rawIssueId: string): HeldIssue | null {
  return localHeldIssueReader?.(rawIssueId.trim().toUpperCase()) ?? null;
}

type MembershipReader = (issueId: string) => boolean | null | Promise<boolean | null>;
let localMembershipReader: MembershipReader | null = null;

/** The dashboard's own reader of the pipeline membership. Returns the function that takes it back. */
export function setPipelineMembershipReader(reader: MembershipReader): () => void {
  localMembershipReader = reader;
  return () => { if (localMembershipReader === reader) localMembershipReader = null; };
}

async function askForMembership(issueId: string): Promise<boolean | null> {
  if (process.env.VITEST) throw new Error('no pipeline membership reader registered');
  const origin = internalDashboardOrigin();
  const url = new URL('/api/issues/states', origin);
  url.searchParams.set('ids', issueId);
  url.searchParams.set('pipeline', '1');
  const body = await withRequestLimit('pipeline membership', REQUEST_LIMIT_MS, async (signal) => {
    const response = await fetch(url, { signal, headers: { ...dashboardAuthHeaders(), origin } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json() as { inPipeline?: Record<string, boolean> };
  });
  return body.inPipeline?.[issueId] ?? null;
}

/**
 * PAN-7462: whether the dashboard holds the issue as in the pipeline. Null when
 * it does not know, or cannot be asked. Never causes a request to a tracker or a forge.
 */
export async function readKnownPipelineMembership(rawIssueId: string): Promise<boolean | null> {
  const issueId = rawIssueId.trim().toUpperCase();
  try {
    return await (localMembershipReader ?? askForMembership)(issueId);
  } catch {
    return null;
  }
}

async function askDashboard(issueIds: readonly string[], { heldOnly }: IssueStatesOptions): Promise<IssueStates> {
  // A test must not reach the dashboard of the machine it runs on.
  if (process.env.VITEST) throw new Error('no issue state reader registered');
  const states = new Map<string, KnownIssueState>();
  const origin = internalDashboardOrigin();
  for (let offset = 0; offset < issueIds.length; offset += ISSUE_STATES_PER_REQUEST) {
    const url = new URL('/api/issues/states', origin);
    url.searchParams.set('ids', issueIds.slice(offset, offset + ISSUE_STATES_PER_REQUEST).join(','));
    if (heldOnly) url.searchParams.set('pipeline', '1');
    const body = await withRequestLimit('issue states', REQUEST_LIMIT_MS, async (signal) => {
      const response = await fetch(url, { signal, headers: { ...dashboardAuthHeaders(), origin } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json() as { states?: Record<string, KnownIssueState> };
    });
    for (const [issueId, state] of Object.entries(body.states ?? {})) states.set(issueId, state);
  }
  return states;
}

/** The known state of each issue, by upper-case ID. An issue that is missing from the answer is unknown. */
export async function readIssueStates(issueIds: readonly string[], options: IssueStatesOptions = {}): Promise<IssueStates | null> {
  const ids = [...new Set(issueIds.map((id) => id.trim().toUpperCase()).filter(Boolean))];
  if (ids.length === 0) return new Map();
  try {
    return await (localReader ?? askDashboard)(ids, options);
  } catch {
    return null;
  }
}
