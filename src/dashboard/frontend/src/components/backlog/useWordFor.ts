import { derivedForIssue } from '../../lib/pipeline-state';
import { useDashboardStore } from '../../lib/store';
import { useWordsOf } from '../issue-times/useWordsOf';
import { listedStateOf } from './list/backlogRows';
import type { PipelineState } from './sequence';

/** The word of another issue, for example "Building"; null when nothing says where it stands. `facts`: its own of the sequence. */
export type WordFor = (issueId: string, facts?: PipelineState) => string | null;

export function useWordFor(): WordFor {
  const wordsOf = useWordsOf();
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  return (issueId, facts) => (facts || derivedForIssue(derivedById, { identifier: issueId })
    ? wordsOf(issueId, facts && listedStateOf(facts)).text
    : null);
}
