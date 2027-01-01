/**
 * "When it merges" in Overview (PAN-8036): the merge rule of the issue, the same one that Work, Merge shows. An issue
 * that is merged or closed has none, and neither has one that stays on this computer, because nothing merges it by itself.
 */
import { useDerivedIssueState } from '../../lib/store';
import { AutoMergeToggle, useAutoMergePolicy } from '../AutoMergeToggle';

export function WhenItMerges({ issueId, headingClass }: { issueId: string; headingClass: string }) {
  const derived = useDerivedIssueState(issueId);
  const rule = useAutoMergePolicy(issueId);
  if (!derived || derived.state === 'merged' || derived.state === 'closed' || derived.staysLocal) return null;
  return (
    <section data-testid="drawer-details-when-it-merges">
      <h3 className={headingClass}>When it merges</h3>
      <AutoMergeToggle issueId={issueId} />
      <p className="mt-[6px] text-[12px] text-muted-foreground">
        Auto: by itself, after review and tests, when its project allows that. Hold: it waits for you.
        {rule === undefined ? ' Overdeck does not know yet which one applies.' : null}
      </p>
    </section>
  );
}
