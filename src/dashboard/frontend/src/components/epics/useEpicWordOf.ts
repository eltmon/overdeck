/** The words of an epic's tickets that Overdeck has a state for (PAN-8028). The tracker's status stays for the others. */
import { derivedForIssue } from '../../lib/pipeline-state';
import { useDashboardStore } from '../../lib/store';
import { useWordsOf } from '../issue-times/useWordsOf';
import type { EpicWordOf } from './epicModel';

export function useEpicWordOf(): EpicWordOf {
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const wordsOf = useWordsOf();
  return (key) => (derivedForIssue(derivedById, { identifier: key }) ? wordsOf(key).text : undefined);
}
