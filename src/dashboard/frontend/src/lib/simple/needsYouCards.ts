/**
 * PAN-5371 · C-SIMPLE — one Needs-you card per shared selector item, plus
 * the two secondary sections (Planned, not started / Having trouble) for the
 * Simple reasons the shared selector does not count (N-D3, N-D5, N-D6).
 *
 * Pure functions only — `SimpleHomePage` composes them. Imports only types
 * from ./derive and ../selectors/needsYou: `fr7-conversation-pending-input.test.tsx`
 * mocks ./derive with a factory, so a value import from it would break that test.
 */
import type { NeedsYouItem } from '../selectors/needsYou';
import type { PendingInputSubject } from '../store';
import type { NeedsYouKind, SimpleHomeBuckets, SimpleIssueDerivation } from './derive';
import { SIMPLE_STRINGS } from './strings';

export type SimpleNeedsYouCardKind = NeedsYouKind | 'item';

export interface SimpleNeedsYouCard {
  item: NeedsYouItem;
  derivation: SimpleIssueDerivation | undefined;
  card: SimpleNeedsYouCardKind;
  /** Plain-language heading for an 'item' card (N-D5). */
  title: string;
}

/** The upper-case issue id this item is about (PAN-5684), else undefined. */
export function issueIdOfItem(item: NeedsYouItem): string | undefined {
  return item.issueId?.toUpperCase();
}

/**
 * True when the item takes the place of its issue's own row and actions. A Flywheel item and an
 * agent's question (PAN-7201) only ask something about the issue: their cards hold none of its
 * actions, so the issue keeps its row beside them (PAN-5684 D10).
 */
export function standsForIssue(item: NeedsYouItem): boolean {
  return item.kind !== 'flywheel' && !item.decision?.agentQuestion;
}

/** The upper-case ids of every issue an item stands for (N-D6). */
export function coveredIssueIds(items: readonly NeedsYouItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (!standsForIssue(item)) continue;
    const id = issueIdOfItem(item);
    if (id) ids.add(id);
  }
  return ids;
}

/** N-D3/N-D5: one card per shared item, in the selector's order. `byIdentifier` is keyed by lower-case issue id. */
export function simpleNeedsYouCards(
  items: readonly NeedsYouItem[],
  byIdentifier: ReadonlyMap<string, SimpleIssueDerivation>,
): SimpleNeedsYouCard[] {
  return items.map((item) => {
    const issueId = issueIdOfItem(item);
    // A decision (a budget hold, a push that waits) and an Activity row have their own text and buttons,
    // which the issue's state must not replace.
    const derivation = issueId && standsForIssue(item) && item.kind !== 'decision' && !(item.kind === 'issue' && item.row) ? byIdentifier.get(issueId.toLowerCase()) : undefined;

    let card: SimpleNeedsYouCardKind;
    if (derivation && derivation.display.state === 'needs-you') {
      card = derivation.display.needsYouReason ?? 'problems';
    } else if (derivation && item.subject) {
      card = 'question';
    } else {
      card = 'item';
    }

    const title = card === 'item'
      ? (item.kind === 'flywheel' && !item.issueId ? SIMPLE_STRINGS.home.waitingDecisionTitle : item.title)
      : item.title;

    return { item, derivation, card, title };
  });
}

export interface SimpleSecondarySections {
  readyToStart: SimpleIssueDerivation[];
  trouble: { derivation: SimpleIssueDerivation; kind: 'stuck' | 'problems' }[];
}

/** N-D6: the displaced Simple reasons, minus issues already listed as Needs-you cards. */
export function simpleSecondarySections(
  bucketNeedsYou: SimpleHomeBuckets['needsYou'],
  items: readonly NeedsYouItem[],
): SimpleSecondarySections {
  const covered = coveredIssueIds(items);
  const readyToStart: SimpleIssueDerivation[] = [];
  const trouble: { derivation: SimpleIssueDerivation; kind: 'stuck' | 'problems' }[] = [];

  for (const entry of bucketNeedsYou) {
    if (covered.has(entry.derivation.issue.identifier.toUpperCase())) continue;
    if (entry.kind === 'start-work') {
      readyToStart.push(entry.derivation);
    } else if (entry.kind === 'stuck' || entry.kind === 'problems') {
      trouble.push({ derivation: entry.derivation, kind: entry.kind });
    }
    // entry.kind === 'question': not shown outside the shared list (N-D6).
  }

  return { readyToStart, trouble };
}

/**
 * PAN-6033 (FR-7, D-1): the one structured Channels permission request a
 * Needs-you row can allow inline. Pane-detected prompts (`permissionView`
 * set) and subjects with several requests stay "Open only" (PAN-6014).
 */
export function allowOnceTarget(subject: PendingInputSubject | undefined): { agentId: string; requestId: string } | null {
  if (!subject || subject.permissionView !== undefined) return null;
  if (subject.permissionRequestIds.length !== 1) return null;
  return { agentId: subject.agentId, requestId: subject.permissionRequestIds[0] };
}
