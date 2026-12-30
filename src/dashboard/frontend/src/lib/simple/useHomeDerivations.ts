/**
 * PAN-6033 (D-5) — the Home derivations shared by Simple and Advanced Home.
 *
 * Both modes build their Needs-you, Ready, Working, Finished, Just filed and
 * Having-trouble rows from this one hook, so the Simple card list and the
 * Advanced table are the same list in two densities. Needs-you rows come from
 * the shared selector (PAN-5371), so Home's count equals the top bar's.
 * No manual memoization: the React Compiler memoizes this hook.
 */
import type { AgentSnapshot } from '@overdeck/contracts';
import { useWordsOf } from '../../components/issue-times/useWordsOf';
import { useDashboardStore } from '../store';
import type { Issue } from '../../types';
import { useNeedsYouItems, type NeedsYouItem } from '../selectors/needsYou';
import {
  bucketSimpleHome,
  deriveSimpleIssue,
  type SimpleHomeBuckets,
  type SimpleIssueDerivation,
} from './derive';
import {
  coveredIssueIds,
  simpleNeedsYouCards,
  simpleSecondarySections,
  type SimpleNeedsYouCard,
  type SimpleSecondarySections,
} from './needsYouCards';
import { justFiled } from './justFiled';

export interface HomeDerivations {
  derivations: SimpleIssueDerivation[];
  buckets: SimpleHomeBuckets;
  /** Keyed by lower-case issue identifier. */
  byIdentifier: Map<string, SimpleIssueDerivation>;
  needsItems: NeedsYouItem[];
  cards: SimpleNeedsYouCard[];
  secondary: SimpleSecondarySections;
  /** Upper-case ids of issues a Needs-you item already covers. */
  covered: Set<string>;
  /** Working issues not already covered by a Needs-you item. */
  working: SimpleIssueDerivation[];
  filed: SimpleIssueDerivation[];
}

export function useHomeDerivations(): HomeDerivations {
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const panesById = useDashboardStore((s) => s.backendPanesById);
  const needsItems = useNeedsYouItems();
  const wordsOf = useWordsOf();

  const issues = (issuesRaw as Issue[]) ?? [];
  const allAgents = Object.values(agentsById ?? {}) as AgentSnapshot[];
  const agentsByIssue = new Map<string, AgentSnapshot[]>();
  for (const a of allAgents) {
    const key = a.issueId?.toLowerCase();
    if (!key) continue;
    const list = agentsByIssue.get(key) ?? [];
    list.push(a);
    agentsByIssue.set(key, list);
  }
  const panes = Object.values(panesById ?? {});
  const derivations = issues.map((issue) =>
    deriveSimpleIssue(
      issue,
      wordsOf(issue.identifier),
      agentsByIssue.get(issue.identifier.toLowerCase()) ?? [],
      derivedByIssueId?.[issue.identifier],
      panes.filter((pane) => pane.issue?.toUpperCase() === issue.identifier.toUpperCase()),
    ),
  );
  const buckets = bucketSimpleHome(derivations);
  const byIdentifier = new Map(derivations.map((d) => [d.issue.identifier.toLowerCase(), d]));

  const cards = simpleNeedsYouCards(needsItems, byIdentifier);
  const secondary = simpleSecondarySections(buckets.needsYou, needsItems);
  const covered = coveredIssueIds(needsItems);
  const working = buckets.working.filter((d) => !covered.has(d.issue.identifier.toUpperCase()));
  const filed = justFiled(derivations);

  return { derivations, buckets, byIdentifier, needsItems, cards, secondary, covered, working, filed };
}
