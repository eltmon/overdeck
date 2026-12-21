import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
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

/** PAN-6947: an unlistable path (a file named `specs`, no read permission) counts as empty, so its siblings still count. */
function nonEmptyFileNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names.filter((name) => hasNonEmptyFile(join(directory, name)));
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

/** PAN-6943: the book's plan directory, then the work project's when it is another path. */
export function orderPrdDirs(stateRoot: string, issueId: string, sources?: OrderIssueSources): OrderPrdDir[] {
  const dirs: OrderPrdDir[] = [{ dir: stateRoot, project: sources?.bookProject ?? null }];
  const workDir = sources?.workPlanDirOf(issueId) ?? null;
  if (workDir && resolve(workDir) !== resolve(stateRoot)) {
    dirs.push({ dir: workDir, project: sources?.workProjectOf(issueId) ?? null });
  }
  return dirs;
}

/** Each directory in `orderPrdDirs(stateRoot, issueId, sources)` is listed lazily, on its first use. */
export function createOrderPrdLookup(stateRoot: string, sources?: OrderIssueSources): (issueId: string) => boolean {
  const byDir = new Map<string, (issueId: string) => boolean>();
  const lookupFor = (dir: string) => {
    let lookup = byDir.get(dir);
    if (!lookup) {
      lookup = prdLookupForDir(dir);
      byDir.set(dir, lookup);
    }
    return lookup;
  };
  return (issueId: string) => orderPrdDirs(stateRoot, issueId, sources).some(({ dir }) => lookupFor(dir)(issueId));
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

  // PAN-6923 D-5: foreign-project never blocks, and does not need the issue store.
  if (sources) {
    warns.push(...foreignProjectFindings(book.items.map((item) => item.issue.toUpperCase()), sources));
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
  const hasPrd = options.hasPrd ?? createOrderPrdLookup(stateRoot, prdSources);
  for (const item of book.items) {
    if (item.lane !== 'B' || hasPrd(item.issue)) continue;
    const finding: OrderBookFinding = {
      code: 'missing-prd',
      issue: item.issue,
      message: missingPrdMessage(item.issue, orderPrdDirs(stateRoot, item.issue, prdSources)),
    };
    if (item.planAtPickup) warns.push(finding);
    else blocks.push(finding);
  }

  return { blocks, warns };
}
