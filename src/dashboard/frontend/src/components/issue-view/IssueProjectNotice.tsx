/**
 * PAN-8168: one line under the title of the drawer, when the project of the issue is missing: the project list could not
 * be read, or the issue belongs to no project. A list that is only slow gets no line.
 */
import { useState } from 'react';

import { RowButton } from '../home/sheet/RowButton';
import { useIssueProject } from './useIssueProject';

export function IssueProjectNotice({ issueId }: { issueId: string }) {
  const { state, asking, readAgain } = useIssueProject(issueId);
  // A new read that starts between two attempts sets the state back to "reading": the line and its button stay for it.
  const [hasFailed, setHasFailed] = useState(false);
  if (state === 'failed' && !hasFailed) setHasFailed(true);

  if (state === 'none') {
    return <p data-testid="issue-project-notice" className="mb-[6px] break-words text-xs text-muted-foreground">{issueId} belongs to no project in Overdeck.</p>;
  }
  if (state !== 'failed' && !(state === 'reading' && hasFailed)) return null;
  return (
    <div role="status" data-testid="issue-project-notice" className="mb-[6px] flex flex-wrap items-center gap-x-[8px] gap-y-[4px] text-xs text-muted-foreground">
      <span className="min-w-0 break-words">Overdeck could not read the list of your projects, so parts of this issue are missing.</span>
      <RowButton busy={asking} onClick={readAgain}>{asking ? 'Trying again…' : 'Try again'}</RowButton>
    </div>
  );
}
