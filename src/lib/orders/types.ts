import { OrderBook as OrderBookSchema } from '@overdeck/contracts';
import { Schema } from 'effect';

export {
  OrderBook,
  OrderBookIndexEntry,
  OrderBookItem,
  OrderBookLane,
  OrderBookPosture,
  OrderBookSettings,
  OrderBookStatus,
} from '@overdeck/contracts';
export type {
  OrderBook as OrderBookType,
  OrderBookIndexEntry as OrderBookIndexEntryType,
  OrderBookItem as OrderBookItemType,
  OrderBookLane as OrderBookLaneType,
  OrderBookPosture as OrderBookPostureType,
  OrderBookSettings as OrderBookSettingsType,
  OrderBookStatus as OrderBookStatusType,
} from '@overdeck/contracts';

export type OrderBookParseError = { ok: false; error: string };
export type OrderBookParseResult =
  | { ok: true; book: typeof OrderBookSchema.Type }
  | OrderBookParseError;

const decodeOrderBook = Schema.decodeUnknownSync(OrderBookSchema);

export function parseOrderBookJson(value: unknown): OrderBookParseResult {
  try {
    return { ok: true, book: decodeOrderBook(value) };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid order book: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface OrderIssueState {
  issue: string;
  open: boolean;
  parked: boolean;
  /** PAN-7353: the issue is an epic; it lands only when the tracker issue is closed. */
  epic?: true;
  /** PAN-7353: the issue carries `closed-out`. While open, it was reopened after its close-out. */
  closedOut?: true;
  /** PAN-7627: closed as not planned or as a duplicate, or canceled by a label, and never closed out. */
  abandoned?: true;
  /** PAN-7627: the issue is open and carries `merged` or `verifying-on-main`. */
  mergedLabel?: true;
}

export type OrderIssueLookup = (
  issueIds: readonly string[],
) => ReadonlyMap<string, OrderIssueState>;

export interface OrderBookItemProgress {
  issue: string;
  lane: typeof import('@overdeck/contracts').OrderBookLane.Type;
  order: number;
  closed: boolean;
  parked: boolean;
  terminal: boolean;
  /**
   * PAN-6944: set only on a spanning issue the tracker reports closed while its
   * merge proof is missing or unmerged. Such an item is not closed, not landed
   * and not terminal. Absent on every ordinary issue.
   */
  incomplete?: true;
  /**
   * PAN-7353: the tracker issue is open, but its pull request is merged and no
   * other is open. It releases dependents; it is not closed, terminal or
   * counted as landed.
   */
  merged?: true;
  /**
   * PAN-7627: closed without its work being done. It is closed and terminal and
   * releases its dependents, but it is not counted as landed.
   */
  abandoned?: true;
}

/**
 * PAN-6944: upper-case spanning issue → whether `verifyEveryMemberPr` proved every member PR merged.
 * PAN-7353: an open ordinary issue has `true` when its merge releases dependents.
 */
export type SpanningLandings = ReadonlyMap<string, boolean>;

export interface OrderBookProgress {
  bookId: string;
  total: number;
  landed: number;
  items: readonly OrderBookItemProgress[];
  drained: boolean;
}

export type OrderBookFindingCode =
  | 'empty-book'
  | 'issue-not-open'
  // PAN-7627: closed without its work being done. Blocks a draft, warns in any other phase.
  | 'issue-abandoned'
  | 'duplicate-membership'
  | 'unresolved-prerequisite'
  | 'prerequisite-cycle'
  | 'missing-prd'
  | 'issue-store-unavailable'
  // PAN-6057: a start-time note that a routed plan is near its usage limit (never blocks).
  | 'headroom'
  // PAN-6923: no connected tracker can resolve one or more issues.
  | 'tracker-not-connected'
  // PAN-6923: an issue belongs to another registered project (never blocks).
  | 'foreign-project'
  // PAN-6944: a spanning issue's pinned home project cannot be read.
  | 'home-unresolved'
  // PAN-7807: tickets of a prefix that several projects share, with no home project chosen.
  | 'home-missing';

export interface OrderBookFinding {
  code: OrderBookFindingCode;
  issue: string;
  message: string;
  /** Every issue the finding is about, when it is about more than `issue` (PAN-6923). */
  issues?: string[];
  /** The Settings section that fixes it (PAN-6923). */
  settingsSection?: 'tracker-keys';
}

export interface OrderBookValidationResult {
  blocks: OrderBookFinding[];
  warns: OrderBookFinding[];
}
