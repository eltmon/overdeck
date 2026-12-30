/**
 * PAN-8031 — the one line between an agent's header and its transcript: the
 * issue it works on, the issue's state in words, and who started the agent.
 * A press on the issue opens the drawer, which has everything else about it.
 */
import type { DirectoryEntry } from '@overdeck/contracts';

import { useIssueStanding } from '../../CommandDeck/useIssueStanding';
import { useIssueTimes } from '../../issue-times/useIssueTimes';
import { IssueOpener } from '../../issue-link/IssueOpener';
import { parentLabel } from './directory-tree';

function IssuePart({ issueId, issueTitle }: { issueId: string; issueTitle: string | null }) {
  const { derived, words } = useIssueTimes(issueId, useIssueStanding(issueId));
  return (
    <span className="flex min-w-0 max-w-full items-baseline gap-2">
      <IssueOpener issueId={issueId} title={issueTitle ?? undefined} className="min-w-0 truncate text-foreground">
        <span className="font-mono-ui">{issueId}</span>
        {issueTitle && <span className="font-medium"> {issueTitle}</span>}
      </IssueOpener>
      {derived && <span data-component="directory-issue-word" className="shrink-0 text-muted-foreground">{words.text}</span>}
    </span>
  );
}

export function DirectoryIssueLine({ entry, parent, onSelectEntry }: {
  entry: DirectoryEntry;
  /** The starter's own entry; undefined when the page does not list it. */
  parent: DirectoryEntry | undefined;
  onSelectEntry: (entryId: string) => void;
}) {
  if (!entry.issueId && !entry.parentId) return null;
  const spawnedBy = entry.parentId ? `Spawned by ${parentLabel(entry.parentId, parent)}` : null;
  return (
    <div data-component="directory-issue-line" className="flex shrink-0 flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border px-4 py-2 text-[12px]">
      {entry.issueId && <IssuePart issueId={entry.issueId} issueTitle={entry.issueTitle} />}
      {spawnedBy && (
        <button
          type="button"
          onClick={() => parent && onSelectEntry(parent.id)}
          disabled={!parent}
          className="max-w-full text-left text-muted-foreground [overflow-wrap:anywhere] enabled:hover:text-foreground disabled:cursor-default"
        >
          {spawnedBy}
        </button>
      )}
    </div>
  );
}
