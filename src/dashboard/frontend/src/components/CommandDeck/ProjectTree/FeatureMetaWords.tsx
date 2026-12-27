/**
 * The words on an issue row's second line. A component of its own, so that only
 * these few words follow the clock: "closes by itself at 17:44" must go away when
 * that time is long over (PAN-7452). It uses the 5 s tick that the app shell keeps
 * running anyway.
 */
import type { DerivedCloseOut } from '@overdeck/contracts';
import { mergedWords } from '../../../lib/mergedWords';
import { useSharedTick } from '../../../lib/useSharedTick';
import type { IssueStanding } from '../issueStanding';
import { featureRowMetaParts, type FeatureRowMetaInput } from './featureRowMeta';

export function FeatureMetaWords({ closeOut, standing, ...row }: Omit<FeatureRowMetaInput, 'merged' | 'standing'> & { closeOut?: DerivedCloseOut; standing?: IssueStanding | null }) {
  const now = useSharedTick();
  const merged = mergedWords(closeOut, now.getTime());
  // The first part is about the close-out or who builds the issue, so it has the full reason as its hover text.
  const showsMerged = !standing && !row.needsYou && row.phase === 'ship' && row.shipStatus === 'merged';
  const needsYou = row.needsYou || (showsMerged && merged.needsYou);
  return featureRowMetaParts({ ...row, merged, standing: standing?.text }).map((part, index) => (
    <span
      key={part}
      className={index === 0 && needsYou ? 'text-state-needs-you' : 'text-muted-foreground'}
      title={index > 0 || row.needsYou ? undefined : standing?.title ?? (showsMerged ? merged.title : undefined)}
    >
      {index > 0 && <span aria-hidden> · </span>}
      {part}
    </span>
  ));
}
