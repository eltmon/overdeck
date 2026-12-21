import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { getProjectSync } from '../projects.js';
import { hasRegisteredMembers, IncompleteMembershipError, readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { homeWorkspacePath } from '../workspace-manager/member-attach.js';
import { emptyBookTrackerFinding, foreignProjectFindings, trackerFindings, unresolvedIssueMessage } from './issue-sources.js';
import type { OrderIssueSources, OrderProjectRef } from './issue-sources.js';
import { listBooks, orderIssueStoreStatus } from './resolver.js';
import { liveOrderIssueLookup } from './resolver.js';
import type {
  OrderBookFinding,
  OrderBookValidationResult,
  OrderIssueLookup,
} from './types.js';

/**
 * PAN-6943: the missing-PRD check (below) searches the book's own plan
 * directory, then the plan directory of the project that runs the issue's
 * work (`OrderIssueSources.workPlanDirOf`), when that is a different path.
 *
 * PAN-6944: a spanning issue (one with registered member projects) is pinned
 * to its home project by the host membership record. Its PRD is searched only
 * in that home: the issue's feature workspace draft, then the home's plan
 * directory. The book's own directory and the work project are never
 * searched for it. A home that cannot be resolved gives `home-unresolved`.
 */

function hasNonEmptyFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
  } catch {
    return false;
  }
}

function issuePattern(issueId: string): RegExp {
  const escaped = issueId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[-_])${escaped}(?:[-_.]|$)`, 'i');
}

function nonEmptyFileNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => hasNonEmptyFile(join(directory, name)));
}

function prdLookupForDir(dir: string): (issueId: string) => boolean {
  const draftNames = new Set([
    ...nonEmptyFileNames(join(dir, 'drafts')),
    ...nonEmptyFileNames(join(dir, '.pan', 'drafts')),
  ].map((name) => name.toLowerCase()));
  const specNames = [
    ...nonEmptyFileNames(join(dir, 'specs')),
    ...nonEmptyFileNames(join(dir, '.pan', 'specs')),
  ];
  return (issueId: string) => {
    const lower = issueId.toLowerCase();
    if (draftNames.has(`${lower}.md`)) return true;
    const pattern = issuePattern(issueId);
    return specNames.some((name) => pattern.test(name));
  };
}

export interface OrderPrdDir {
  dir: string;
  project: OrderProjectRef | null;
}

/** PAN-6944: a spanning issue's pinned home key, or why its membership record could not be read. */
export type OrderPinnedHome = { home: string; error?: undefined } | { home: null; error: string };

/** PAN-6944: upper-case issue ID → pinned home. Only spanning issues have an entry. */
export type OrderPinnedHomes = ReadonlyMap<string, OrderPinnedHome>;

/**
 * PAN-6944: the pinned home of every spanning issue in `issueIds`. An ordinary
 * issue costs one stat and gets no entry. A corrupt record is caught per issue
 * and kept as an error entry, so one bad record blocks its own issue
 * (`home-unresolved`) without failing the whole read.
 */
export function orderPinnedHomes(issueIds: Iterable<string>): Map<string, OrderPinnedHome> {
  const homes = new Map<string, OrderPinnedHome>();
  for (const raw of issueIds) {
    const issue = raw.toUpperCase();
    if (homes.has(issue)) continue;
    try {
      if (!hasRegisteredMembers(issue)) continue;
      const home = readIssueMembersSync(issue)?.home;
      homes.set(issue, home ? { home } : { home: null, error: `the membership record of ${issue} names no home` });
    } catch (error) {
      if (!(error instanceof IncompleteMembershipError)) throw error;
      homes.set(issue, { home: null, error: error.message });
    }
  }
  return homes;
}

type ResolvedOrderHome =
  | { ok: true; project: OrderProjectRef; planDir: string; workspacePanDir: string }
  | { ok: false; key: string | null; reason: string };

/** PAN-6944: the registered home's plan directory and the issue's feature workspace. Never throws. */
function resolveOrderHome(issueId: string, pinned: OrderPinnedHome): ResolvedOrderHome {
  if (pinned.home === null) return { ok: false, key: null, reason: pinned.error };
  const key = pinned.home;
  const config = getProjectSync(key);
  if (!config) return { ok: false, key, reason: `home project ${key} is not registered` };
  try {
    return {
      ok: true,
      project: { key, name: config.name },
      planDir: getProjectPanPaths(config.path).panDir,
      // The workspace's own plan home, as `findDraftPrd` resolves it (`getIssueDraftPath`).
      workspacePanDir: getProjectPanPaths(homeWorkspacePath(config, issueId)).panDir,
    };
  } catch (error) {
    return { ok: false, key, reason: `the plan directory of home project ${key} could not be resolved (${(error as Error).message})` };
  }
}

/** The issue's own draft in its feature workspace: exact names, never a directory listing. */
function hasWorkspaceDraft(workspacePanDir: string, issueId: string): boolean {
  const dir = join(workspacePanDir, 'drafts');
  return hasNonEmptyFile(join(dir, `${issueId.toLowerCase()}.md`)) || hasNonEmptyFile(join(dir, `${issueId.toUpperCase()}.md`));
}

/** PAN-6944: the home of a pinned issue, as one `home-unresolved` finding when it does not resolve, else null. */
export function orderHomeFinding(issueId: string, pinnedHomes?: OrderPinnedHomes): OrderBookFinding | null {
  const pinned = pinnedHomes?.get(issueId.toUpperCase());
  if (!pinned) return null;
  const home = resolveOrderHome(issueId, pinned);
  if (home.ok) return null;
  return {
    code: 'home-unresolved',
    issue: issueId,
    message: home.key
      ? `${issueId} spans registered projects and is pinned to home project ${home.key}, but Overdeck cannot read that home: ${home.reason}. Register the project again or repair the issue's membership record.`
      : `${issueId} spans registered projects, but Overdeck cannot read its home: ${home.reason}`,
  };
}

/**
 * PAN-6943: the book's plan directory, then the work project's when it is another path.
 * PAN-6944: for a pinned issue, only its home's feature workspace drafts and plan directory;
 * none when the home does not resolve.
 */
export function orderPrdDirs(stateRoot: string, issueId: string, sources?: OrderIssueSources, pinnedHomes?: OrderPinnedHomes): OrderPrdDir[] {
  const pinned = pinnedHomes?.get(issueId.toUpperCase());
  if (pinned) {
    const home = resolveOrderHome(issueId, pinned);
    if (!home.ok) return [];
    return [
      { dir: home.workspacePanDir, project: home.project },
      { dir: home.planDir, project: home.project },
    ];
  }
  const dirs: OrderPrdDir[] = [{ dir: stateRoot, project: sources?.bookProject ?? null }];
  const workDir = sources?.workPlanDirOf(issueId) ?? null;
  if (workDir && resolve(workDir) !== resolve(stateRoot)) {
    dirs.push({ dir: workDir, project: sources?.workProjectOf(issueId) ?? null });
  }
  return dirs;
}

/**
 * Each directory in `orderPrdDirs(stateRoot, issueId, sources)` is listed lazily, on its first use.
 * PAN-6944: a pinned issue checks its own workspace draft, then one index per distinct home
 * plan directory per lookup; an unresolved home has no PRD.
 */
export function createOrderPrdLookup(
  stateRoot: string,
  sources?: OrderIssueSources,
  pinnedHomes?: OrderPinnedHomes,
): (issueId: string) => boolean {
  const byDir = new Map<string, (issueId: string) => boolean>();
  const lookupFor = (dir: string) => {
    let lookup = byDir.get(dir);
    if (!lookup) {
      lookup = prdLookupForDir(dir);
      byDir.set(dir, lookup);
    }
    return lookup;
  };
  return (issueId: string) => {
    const pinned = pinnedHomes?.get(issueId.toUpperCase());
    if (pinned) {
      const home = resolveOrderHome(issueId, pinned);
      return home.ok && (hasWorkspaceDraft(home.workspacePanDir, issueId) || lookupFor(home.planDir)(issueId));
    }
    return orderPrdDirs(stateRoot, issueId, sources).some(({ dir }) => lookupFor(dir)(issueId));
  };
}

/**
 * PAN-6944: the registered home of each pinned issue whose home resolves, keyed by upper-case
 * ID, in the shape `orderWorkProjectOf` takes. Dispatch uses it to route like the PRD lookup.
 */
export function orderHomeRefs(pinnedHomes: OrderPinnedHomes): Map<string, OrderProjectRef> {
  const refs = new Map<string, OrderProjectRef>();
  for (const [issue, pinned] of pinnedHomes) {
    const home = resolveOrderHome(issue, pinned);
    if (home.ok) refs.set(issue, home.project);
  }
  return refs;
}

/** M-14: names every directory the PRD check looked in. */
function missingPrdMessage(issueId: string, dirs: readonly OrderPrdDir[]): string {
  const places = dirs.map(({ dir, project }) => (project ? `${dir} (project ${project.name})` : dir));
  return `${issueId} has no draft PRD or canonical spec. Overdeck looked for drafts/${issueId.toLowerCase()}.md and a spec named for ${issueId} in ${places.join(' and ')}.`;
}

function findCycle(book: OrderBook): string[] | null {
  const issues = new Set(book.items.map((item) => item.issue.toUpperCase()));
  const edges = new Map(
    book.items.map((item) => [
      item.issue.toUpperCase(),
      item.prereqs.map((prereq) => prereq.toUpperCase()).filter((prereq) => issues.has(prereq)),
    ]),
  );
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (issue: string): string[] | null => {
    if (visiting.has(issue)) {
      const start = path.indexOf(issue);
      return [...path.slice(start), issue];
    }
    if (visited.has(issue)) return null;
    visiting.add(issue);
    path.push(issue);
    for (const prereq of edges.get(issue) ?? []) {
      const cycle = visit(prereq);
      if (cycle) return cycle;
    }
    path.pop();
    visiting.delete(issue);
    visited.add(issue);
    return null;
  };

  for (const issue of issues) {
    const cycle = visit(issue);
    if (cycle) return cycle;
  }
  return null;
}

export function validateBookForStart(
  stateRoot: string,
  book: OrderBook,
  options: {
    issueLookup?: OrderIssueLookup;
    storeStatus?: () => { started: boolean; issueCount: number };
    storeStarted?: boolean;
    issueSources?: OrderIssueSources;
    hasPrd?: (issueId: string) => boolean;
    books?: readonly OrderBook[];
    /** PAN-6944: read from the host membership records when omitted. */
    pinnedHomes?: OrderPinnedHomes;
  } = {},
): OrderBookValidationResult {
  const blocks: OrderBookFinding[] = [];
  const warns: OrderBookFinding[] = [];

  const storeStarted = options.storeStarted
    ?? (options.issueLookup ? true : (options.storeStatus ?? orderIssueStoreStatus)().started);
  // PAN-6923 D-10: an archived book is validated with no tracker question.
  const sources = book.status === 'complete' ? undefined : options.issueSources;
  const storeUnavailable = !storeStarted;
  if (storeUnavailable) {
    blocks.push({
      code: 'issue-store-unavailable',
      issue: book.id,
      message: 'The dashboard is still starting its issue service. Wait a few seconds, then retry. If this stays, run pan restart.',
    });
  }

  if (book.items.length === 0) {
    if (sources) {
      const trackerFinding = emptyBookTrackerFinding(book.id, sources);
      if (trackerFinding) blocks.push(trackerFinding);
    }
    blocks.push({
      code: 'empty-book',
      issue: book.id,
      message: 'Order book must contain at least one issue',
    });
  }
  const issueLookup = options.issueLookup ?? liveOrderIssueLookup;
  const ids = new Set<string>();
  for (const item of book.items) {
    ids.add(item.issue.toUpperCase());
    item.prereqs.forEach((prereq) => ids.add(prereq.toUpperCase()));
  }
  const issueState = storeUnavailable ? new Map() : issueLookup([...ids]);

  const bookIssues = new Set(book.items.map((item) => item.issue.toUpperCase()));
  let coveredByTracker = new Set<string>();
  if (!storeUnavailable && sources) {
    const unresolvedIds = new Set<string>();
    for (const item of book.items) {
      const issue = item.issue.toUpperCase();
      if (!issueState.has(issue)) unresolvedIds.add(issue);
    }
    for (const item of book.items) {
      for (const rawPrereq of item.prereqs) {
        const prereq = rawPrereq.toUpperCase();
        if (!bookIssues.has(prereq) && !issueState.has(prereq)) unresolvedIds.add(prereq);
      }
    }
    const trackerBlocks = trackerFindings([...unresolvedIds], sources);
    blocks.push(...trackerBlocks);
    coveredByTracker = new Set(trackerBlocks.flatMap((finding) => finding.issues ?? [finding.issue]));
  }

  const pinnedHomes = options.pinnedHomes ?? orderPinnedHomes(book.items.map((item) => item.issue));

  // PAN-6923 D-5: foreign-project never blocks, and does not need the issue store.
  // PAN-6944: an issue whose pinned home is unreadable gets `home-unresolved` instead.
  if (sources) {
    const homeRefs = orderHomeRefs(pinnedHomes);
    const runnable = book.items
      .map((item) => item.issue.toUpperCase())
      .filter((issue) => !pinnedHomes.has(issue) || homeRefs.has(issue));
    warns.push(...foreignProjectFindings(runnable, sources, homeRefs));
  }

  if (!storeUnavailable) {
    for (const item of book.items) {
      const issue = item.issue.toUpperCase();
      const state = issueState.get(issue);
      // A landed issue is normal in a queued or active book; only a draft is
      // still being assembled, so only a draft is blocked by a closed issue.
      if (state && !state.open && book.status !== 'draft') continue;
      if (!state?.open) {
        if (coveredByTracker.has(issue)) continue;
        blocks.push({
          code: 'issue-not-open',
          issue,
          message: state ? `${issue} is not open` : unresolvedIssueMessage(issue, sources),
        });
      }
    }
  }

  for (const other of options.books ?? listBooks(stateRoot)) {
    if (other.id === book.id || other.status === 'complete') continue;
    for (const item of other.items) {
      const issue = item.issue.toUpperCase();
      if (!ids.has(issue) || !book.items.some((candidate) => candidate.issue.toUpperCase() === issue)) continue;
      blocks.push({
        code: 'duplicate-membership',
        issue,
        message: `${issue} already belongs to non-complete order book ${other.id}`,
      });
    }
  }

  if (!storeUnavailable) {
    for (const item of book.items) {
      for (const rawPrereq of item.prereqs) {
        const prereq = rawPrereq.toUpperCase();
        if (!bookIssues.has(prereq) && !issueState.has(prereq) && !coveredByTracker.has(prereq)) {
          blocks.push({
            code: 'unresolved-prerequisite',
            issue: item.issue,
            message: `${item.issue} prerequisite ${prereq} could not be resolved`,
          });
        }
      }
    }
  }

  const cycle = findCycle(book);
  if (cycle) {
    blocks.push({
      code: 'prerequisite-cycle',
      issue: cycle[0]!,
      message: `Prerequisite cycle: ${cycle.join(' → ')}`,
    });
  }

  // PAN-6943 D-5: the PRD search reads projects.yaml, never a tracker, so an archived book uses the sources too.
  const prdSources = options.issueSources;
  const hasPrd = options.hasPrd ?? createOrderPrdLookup(stateRoot, prdSources, pinnedHomes);
  for (const item of book.items) {
    // PAN-6944: checked apart from `hasPrd`, which is a boolean and cannot say why a home is unreadable.
    const homeFinding = orderHomeFinding(item.issue, pinnedHomes);
    if (homeFinding) {
      blocks.push(homeFinding);
      continue;
    }
    if (item.lane !== 'B' || hasPrd(item.issue)) continue;
    const finding: OrderBookFinding = {
      code: 'missing-prd',
      issue: item.issue,
      message: missingPrdMessage(item.issue, orderPrdDirs(stateRoot, item.issue, prdSources, pinnedHomes)),
    };
    if (item.planAtPickup) warns.push(finding);
    else blocks.push(finding);
  }

  return { blocks, warns };
}
