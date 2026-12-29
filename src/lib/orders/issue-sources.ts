/**
 * PAN-6923: pure text and types for naming *why* an order-book issue cannot
 * be resolved — a missing tracker, missing credentials, an unsupported
 * tracker (GitLab), an unregistered prefix, or an unparseable ID — instead of
 * telling the operator to start a dashboard that is already running.
 *
 * Pure module: no import from the dashboard server. The server builds an
 * `OrderIssueSources` (see `order-issue-sources.ts`) and passes it in, the
 * way it already passes `issueLookup`.
 */

import type { IssueHomeStatus } from '../issue-home.js';
import { listNames } from '../issue-home-record.js';
import type { TrackerType } from '../tracker/interface.js';
import type { OrderBookFinding, OrderBookFindingCode, OrderBookValidationResult } from './types.js';

export interface OrderProjectRef {
  key: string;
  name: string;
}

export type OrderIssueTracker =
  | { status: 'connected'; tracker: TrackerType; project: OrderProjectRef | null }
  | { status: 'no-credentials'; tracker: TrackerType; project: OrderProjectRef }
  | { status: 'unsupported'; project: OrderProjectRef }
  | { status: 'no-tracker'; project: OrderProjectRef }
  | { status: 'unregistered'; prefix: string | null };

export interface OrderIssueSources {
  bookProject: OrderProjectRef | null;
  /** The tracker of the book's own project; null when the project is unknown. */
  bookTracker(): OrderIssueTracker | null;
  /**
   * The registered project whose tracker knows the issue; the book project wins a prefix it shares.
   * PAN-7807: a fact of the prefix, so a ticket without a home has an owner too.
   */
  ownerOf(issueId: string): OrderProjectRef | null;
  /** The registered project `pan start` and dispatch run the issue in: its home, null when it has none (PAN-6935, PAN-7807). */
  workProjectOf(issueId: string): OrderProjectRef | null;
  /** The `.pan/` directory of `workProjectOf(issueId)`, or null when no registered project runs the issue (PAN-6943). */
  workPlanDirOf(issueId: string): string | null;
  /** Whether a home project is chosen for the issue, as the start doors judge it (PAN-7807). */
  homeStatusOf(issueId: string): IssueHomeStatus;
  trackerOf(issueId: string): OrderIssueTracker;
  lookupFailure(issueId: string): 'not-found' | 'unavailable' | null;
}

const TRACKER_LABEL: Record<TrackerType, string> = {
  github: 'GitHub',
  linear: 'Linear',
  gitlab: 'GitLab',
  rally: 'Rally',
  jira: 'Jira',
};

/** `A`, `A and B`, `A, B and C`, or `A, B, C and <n> more` from four IDs up. */
function formatIds(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? '';
  if (ids.length === 2) return `${ids[0]} and ${ids[1]}`;
  if (ids.length === 3) return `${ids[0]}, ${ids[1]} and ${ids[2]}`;
  return `${ids.slice(0, 3).join(', ')} and ${ids.length - 3} more`;
}

function noCredentialsFinding(ids: readonly string[], tracker: TrackerType, project: OrderProjectRef): OrderBookFinding {
  return {
    code: 'tracker-not-connected',
    issue: ids[0]!,
    issues: [...ids],
    settingsSection: 'tracker-keys',
    message: `No connected tracker knows ${formatIds(ids)}. Project ${project.name} reads its issues from ${TRACKER_LABEL[tracker]}, which is not connected. Add its credentials in Settings → Tracker Keys, or change the project's tracker if its issues live somewhere else.`,
  };
}

function unsupportedFinding(ids: readonly string[], project: OrderProjectRef): OrderBookFinding {
  return {
    code: 'tracker-not-connected',
    issue: ids[0]!,
    issues: [...ids],
    message: `No connected tracker knows ${formatIds(ids)}. Project ${project.name} reads its issues from GitLab, and Overdeck cannot read GitLab issues.`,
  };
}

function noTrackerFinding(ids: readonly string[], project: OrderProjectRef): OrderBookFinding {
  return {
    code: 'tracker-not-connected',
    issue: ids[0]!,
    issues: [...ids],
    message: `No connected tracker knows ${formatIds(ids)}. Project ${project.name} has no usable tracker. Set its tracker in ~/.overdeck/projects.yaml.`,
  };
}

function unregisteredPrefixFinding(ids: readonly string[], prefix: string): OrderBookFinding {
  return {
    code: 'tracker-not-connected',
    issue: ids[0]!,
    issues: [...ids],
    message: `No connected tracker knows ${formatIds(ids)}. No registered project has the issue prefix ${prefix}.`,
  };
}

function unparseableFinding(ids: readonly string[]): OrderBookFinding {
  return {
    code: 'tracker-not-connected',
    issue: ids[0]!,
    issues: [...ids],
    message: `No connected tracker knows ${formatIds(ids)}. An issue ID looks like PROJ-123.`,
  };
}

type UnconnectedTracker = Exclude<OrderIssueTracker, { status: 'connected' }>;

/** The group an unconnected tracker result falls into, and how to build its finding once every member ID is known. */
function groupFor(tracker: UnconnectedTracker): [key: string, build: (ids: readonly string[]) => OrderBookFinding] {
  switch (tracker.status) {
    case 'no-credentials':
      return [`cred:${tracker.project.key}`, (ids) => noCredentialsFinding(ids, tracker.tracker, tracker.project)];
    case 'unsupported':
      return [`gitlab:${tracker.project.key}`, (ids) => unsupportedFinding(ids, tracker.project)];
    case 'no-tracker':
      return [`none:${tracker.project.key}`, (ids) => noTrackerFinding(ids, tracker.project)];
    case 'unregistered':
      return tracker.prefix === null
        ? ['unparseable', (ids) => unparseableFinding(ids)]
        : [`prefix:${tracker.prefix}`, (ids) => unregisteredPrefixFinding(ids, tracker.prefix!)];
  }
}

/** M-1 to M-5: one finding per owner or unknown prefix, in first-seen order. Connected issues give none. */
export function trackerFindings(issueIds: readonly string[], sources: OrderIssueSources): OrderBookFinding[] {
  const groups = new Map<string, { ids: string[]; build: (ids: readonly string[]) => OrderBookFinding }>();
  for (const issueId of issueIds) {
    const tracker = sources.trackerOf(issueId);
    if (tracker.status === 'connected') continue;
    const [key, build] = groupFor(tracker);
    const existing = groups.get(key);
    if (existing) existing.ids.push(issueId);
    else groups.set(key, { ids: [issueId], build });
  }
  return [...groups.values()].map((group) => group.build(group.ids));
}

/** M-6 to M-8. */
export function unresolvedIssueMessage(issueId: string, sources: OrderIssueSources | undefined): string {
  const fallback = `${issueId} could not be found. Correct the number or remove it from the book.`;
  if (!sources) return fallback;
  const tracker = sources.trackerOf(issueId);
  if (tracker.status !== 'connected') return fallback;

  const label = TRACKER_LABEL[tracker.tracker];
  const failure = sources.lookupFailure(issueId);
  if (failure === 'not-found') {
    const check = tracker.project ? `the tracker of project ${tracker.project.name}` : `the ${label} credentials`;
    return `${issueId} was not found in ${label}. Correct the number or remove it from the book. If other issues are missing too, check ${check}.`;
  }
  if (failure === 'unavailable') {
    return tracker.project
      ? `Overdeck could not check ${issueId} in ${label}, where project ${tracker.project.name} keeps its issues. It tries again within 10 minutes.`
      : `Overdeck could not check ${issueId} in ${label}. It tries again within 10 minutes.`;
  }
  return fallback;
}

/** M-9, or null when the book's tracker is connected or unknown. */
export function emptyBookTrackerFinding(bookId: string, sources: OrderIssueSources): OrderBookFinding | null {
  const tracker = sources.bookTracker();
  if (!tracker) return null;
  switch (tracker.status) {
    case 'no-credentials':
      return {
        code: 'tracker-not-connected',
        issue: bookId,
        settingsSection: 'tracker-keys',
        message: `Project ${tracker.project.name} reads its issues from ${TRACKER_LABEL[tracker.tracker]}, which is not connected. Add its credentials in Settings → Tracker Keys, or change the project's tracker if its issues live somewhere else.`,
      };
    case 'unsupported':
      return {
        code: 'tracker-not-connected',
        issue: bookId,
        message: `Project ${tracker.project.name} reads its issues from GitLab, and Overdeck cannot read GitLab issues.`,
      };
    case 'no-tracker':
      return {
        code: 'tracker-not-connected',
        issue: bookId,
        message: `Project ${tracker.project.name} has no usable tracker. Set its tracker in ~/.overdeck/projects.yaml.`,
      };
    default:
      return null;
  }
}

/**
 * PAN-6944: the project an issue's work runs in. A spanning issue runs in its pinned home
 * (`homeRefs`, keyed by upper-case ID, from `orderHomeRefs`); any other issue runs where `pan start` and dispatch
 * run it. This is never the tracker owner (`ownerOf`), which only decides the shared-prefix text.
 */
export function orderWorkProjectOf(
  issueId: string,
  sources: Pick<OrderIssueSources, 'workProjectOf'>,
  homeRefs?: ReadonlyMap<string, OrderProjectRef>,
): OrderProjectRef | null {
  return homeRefs?.get(issueId.toUpperCase()) ?? sources.workProjectOf(issueId);
}

/**
 * M-10: one warning per project other than the book's own that runs an issue's work. Never
 * blocks (D-5). M-12 (PAN-6935): a separate group, same code, when the book project also claims
 * the issue's prefix, so `ownerOf` says the book owns it but the work runs elsewhere.
 */
export function foreignProjectFindings(
  issueIds: readonly string[],
  sources: OrderIssueSources,
  homeRefs?: ReadonlyMap<string, OrderProjectRef>,
): OrderBookFinding[] {
  const bookProject = sources.bookProject;
  if (!bookProject) return [];
  const groups = new Map<string, { runner: OrderProjectRef; shared: boolean; ids: string[] }>();
  for (const issueId of issueIds) {
    const runner = orderWorkProjectOf(issueId, sources, homeRefs);
    if (!runner || runner.key === bookProject.key) continue;
    const shared = sources.ownerOf(issueId)?.key === bookProject.key;
    const groupKey = `${shared ? 'shared' : 'foreign'}:${runner.key}`;
    const existing = groups.get(groupKey);
    if (existing) existing.ids.push(issueId);
    else groups.set(groupKey, { runner, shared, ids: [issueId] });
  }
  return [...groups.values()].map(({ runner, shared, ids }) => ({
    code: 'foreign-project',
    issue: ids[0]!,
    issues: [...ids],
    message: shared
      ? `The work of ${formatIds(ids)} runs in ${runner.name}, not ${bookProject.name}: both projects use the same issue prefix, and ${ids.length === 1 ? 'its' : 'their'} home is ${runner.name}.`
      : (ids.length === 1
        ? `${ids[0]} belongs to project ${runner.name}, not ${bookProject.name}. Its work runs in ${runner.name}.`
        : `${formatIds(ids)} belong to project ${runner.name}, not ${bookProject.name}. Their work runs in ${runner.name}.`),
  }));
}

/**
 * PAN-7807: one finding per shared prefix for the tickets that have no home project, so nothing can
 * start for them. One ticket gives the refusal text of the start doors; several name the command
 * that lists and sets them together.
 */
export function homeMissingFindings(issueIds: readonly string[], sources: Pick<OrderIssueSources, 'homeStatusOf'>, bookId: string): OrderBookFinding[] {
  const groups = new Map<string, { ids: string[]; status: Extract<IssueHomeStatus, { kind: 'missing' }> }>();
  for (const issueId of issueIds) {
    const status = sources.homeStatusOf(issueId);
    if (status.kind !== 'missing') continue;
    const group = groups.get(status.prefix);
    if (group) group.ids.push(issueId);
    else groups.set(status.prefix, { ids: [issueId], status });
  }
  return [...groups.values()].map(({ ids, status: { prefix, sharers, message } }) => ({
    code: 'home-missing',
    issue: ids[0]!,
    issues: [...ids],
    message: ids.length === 1
      ? message
      : `${formatIds(ids)} have no home project. The prefix ${prefix} ${sharers.length > 1 ? 'is shared by' : 'belongs to'} ${listNames(sharers.map(({ key }) => key))}. Choose their homes on the order book's page, or list them with "pan project home --book ${bookId}".`,
  }));
}

/** Codes an add answer's `warnings` ever carries (PAN-6923 D-6). */
const ADDED_WARNING_CODES = new Set<OrderBookFindingCode>([
  'issue-store-unavailable',
  'tracker-not-connected',
  'issue-not-open',
  'issue-abandoned',
  'foreign-project',
  'home-missing',
]);

/**
 * The findings an add reports: about one of `issueIds`, or about the issue service itself.
 * `closedIssueIds` are the book's closed issues (PAN-6935): validation is silent about a landed
 * issue, but an issue that is closed when it is added is a mistake to name.
 */
export function addedIssueWarnings(
  validation: Pick<OrderBookValidationResult, 'blocks' | 'warns'>,
  issueIds: readonly string[],
  closedIssueIds: readonly string[],
): OrderBookFinding[] {
  const wanted = new Set(issueIds.map((id) => id.toUpperCase()));
  const findings = [...validation.blocks, ...validation.warns].filter((finding) => {
    if (!ADDED_WARNING_CODES.has(finding.code)) return false;
    if (finding.code === 'issue-store-unavailable') return true;
    return (finding.issues ?? [finding.issue]).some((issue) => wanted.has(issue.toUpperCase()));
  });
  const reported = new Set(findings.filter((finding) => finding.code === 'issue-not-open' || finding.code === 'issue-abandoned').map((finding) => finding.issue.toUpperCase()));
  const closed = closedIssueIds.map((id) => id.toUpperCase()).filter((id) => wanted.has(id) && !reported.has(id));
  return [...findings, ...closed.map((issue): OrderBookFinding => ({ code: 'issue-not-open', issue, message: `${issue} is already closed, so nothing will start for it.` }))];
}
