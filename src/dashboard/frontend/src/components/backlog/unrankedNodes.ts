import type { SequenceNode } from './BacklogDAG';

/** One entry of GET /api/backlog/sequence `unranked` (PAN-6981 FR-1). */
export interface UnrankedIssue {
  issueId: string;
  title?: string;
  isEpic: boolean;
  inPipeline: boolean;
  hasPrd: boolean;
  ready: boolean;
  state: NonNullable<SequenceNode['state']>;
}

/** Ranked nodes, then one unranked row per issue the sequence lacks. Returns `nodes` itself when there is nothing to add. */
export function mergeUnrankedNodes(nodes: SequenceNode[], unranked: readonly UnrankedIssue[]): SequenceNode[] {
  if (unranked.length === 0) return nodes;
  const ranked = new Set(nodes.map((node) => node.issueId.toUpperCase()));
  const rows = unranked
    .filter((issue) => !ranked.has(issue.issueId.toUpperCase()))
    .map((issue): SequenceNode => ({
      issueId: issue.issueId, title: issue.title, isEpic: issue.isEpic, state: issue.state,
      rank: 0, size: '', importance: '', score: 0, condition: '', dependsOn: [], why: '',
      gate: 'auto', planning: '', inPipeline: issue.inPipeline, hasPrd: issue.hasPrd, ready: issue.ready,
      unranked: true,
    }));
  return rows.length === 0 ? nodes : [...nodes, ...rows];
}
