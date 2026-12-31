/**
 * Order book view types: the enriched book the orders API returns.
 */
import type { OrderBook } from '@overdeck/contracts';

import type { BlockerLanding } from '../../../../../lib/orders/blocker-landing.js';
import type { BookWorkView } from '../../../../../lib/orders/book-work.js';
import type { OrderReleaseState } from '../../../../../lib/orders/eligibility.js';

export interface OrderBookProgressItemView {
  issue: string;
  closed: boolean;
  parked: boolean;
  terminal: boolean;
  /** PAN-7353: merged but still open in the tracker; it releases its dependents. */
  merged?: boolean;
  /** PAN-7627: closed without its work being done; never counted as landed. */
  abandoned?: boolean;
}

export interface OrderBookProgressView {
  total: number;
  landed: number;
  drained: boolean;
  items?: OrderBookProgressItemView[];
}

export interface OrderBookFindingView {
  code: string;
  issue: string;
  message: string;
  /** Every issue the finding is about, when it is about more than `issue` (PAN-6923). */
  issues?: string[];
  /** The Settings section that fixes it (PAN-6923). */
  settingsSection?: string;
}

/** What the orders page shows for a book (PAN-5597). Derived by the server on every read, never stored. */
export type OrderBookPhase = 'draft' | 'active' | 'queued' | 'archived';

/**
 * A book as the list shows it (PAN-7687). Both reads satisfy it: the full books of one project, and
 * the rows of all projects, which leave out what the server does not know or would have to look up.
 */
export interface BookListRow {
  id: string;
  name: string;
  phase: OrderBookPhase;
  queuePosition: number | null;
  finished: boolean;
  items: ReadonlyArray<{ issue: string }>;
  settings?: OrderBook['settings'];
  progress?: OrderBookProgressView;
  /** Absent when nobody has checked the book, which says nothing about it. */
  validation?: { blocks: OrderBookFindingView[]; warns: OrderBookFindingView[] };
  project?: string;
  projectName?: string | null;
}

export interface OrderBookView extends OrderBook {
  /** The registration key of the book's project, and its display name. */
  project?: string;
  projectName?: string | null;
  /** Server-derived: the book the Flywheel works from is `active`; never re-derive it in the frontend. */
  phase: OrderBookPhase;
  /** 1-based place among queued and active books; null for draft and archived. */
  queuePosition: number | null;
  /** Every issue is terminal and the book has at least one issue. */
  finished: boolean;
  progress: OrderBookProgressView;
  /** PAN-7627: what was left when the server answered. The page counts from live state (`bookWorkOf`). */
  work?: BookWorkView;
  validation?: { blocks: OrderBookFindingView[]; warns: OrderBookFindingView[] };
  itemReadiness?: Record<string, { hasPrd: boolean }>;
  prerequisiteTerminal?: Record<string, boolean>;
  /** PAN-8314: how far each merged prerequisite is, and which one was taken back, by upper-case id. */
  prerequisiteLandings?: Record<string, BlockerLanding>;
  /**
   * PAN-6944: the server's cached release-evidence read by `releasePrereqKey`. A triple with no
   * entry has not been read yet and shows as waiting.
   */
  releaseStates?: Record<string, OrderReleaseState>;
}
