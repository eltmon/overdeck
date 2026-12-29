import type { RemovedWorkspaceFolder } from '../../lib/workspace-types';

/** PAN-7991: says that Overdeck removed the work folder of a finished ticket, and that nothing of the branch is gone. */
export function RemovedFolderNote({ removed }: { removed: RemovedWorkspaceFolder }) {
  const date = new Date(removed.at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return (
    <>
      Overdeck removed the work folder on {date}.
      {removed.branchKept && removed.branch ? (
        <> The branch <span className="break-words font-mono-ui">{removed.branch}</span> is kept. A new folder is made from it when work starts again.</>
      ) : null}
    </>
  );
}
