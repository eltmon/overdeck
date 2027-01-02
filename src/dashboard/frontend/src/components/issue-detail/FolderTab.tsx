/**
 * PAN-8030: the tab "Folder" of an issue: the git state, the app, the terminals,
 * the notes and the time lapse of the issue's folder.
 *
 * `IssueDetail` reads the list of folders and passes the row or its state. This
 * tab never reads the list itself: a component that mounts a new reader of a
 * failed query asks again at once, and a body that changes with each try would
 * then ask without a pause. For the same reason every part below stays mounted
 * while its own read is tried again.
 */
import type { ReactNode } from 'react';
import { History } from 'lucide-react';

import { cn } from '../../lib/utils';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { useOpenTimelapse } from '../workspace/useOpenTimelapse';
import { WorkspaceActionBand, rememberRunSession, useRunSession } from '../workspace/WorkspaceActionBand';
import { useWorkspaceDetail } from '../workspace/workspaceDetail';
import { WorkspaceMemory } from '../workspace/WorkspaceMemory';
import { WorkspaceRunTerminal } from '../workspace/WorkspaceRunTerminal';

const BUTTON = 'inline-flex h-8 shrink-0 items-center gap-[6px] rounded-md border border-border px-3 text-[12px] text-foreground hover:bg-accent';
const TERMINAL_BOX = 'flex h-[420px] min-w-0 flex-col max-sm:h-[320px]';

export interface FolderTabProps {
  /** The issue's row in the workspace registry, or why there is none to show yet. */
  folder: WorkspaceRegistryRow | 'loading' | 'failed';
  /** Reads the list of folders again. */
  onRetry: () => void;
  /** The terminal of the session that the issue shows; null when it shows none. */
  terminal: ReactNode;
}

function ReadFailed({ text, onRetry, testId }: { text: string; onRetry: () => void; testId: string }) {
  return (
    <div role="alert" data-testid={testId} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border bg-card px-4 py-3">
      <p className="min-w-[200px] flex-1 text-[13px] text-destructive-foreground">{text}</p>
      <button type="button" data-testid={`${testId}-retry`} className={BUTTON} onClick={onRetry}>Try again</button>
    </div>
  );
}

export function FolderTab({ folder, onRetry, terminal }: FolderTabProps) {
  if (folder === 'loading') return <p className="text-[13px] text-muted-foreground">Loading the folder…</p>;
  if (folder === 'failed') return <ReadFailed testId="folder-list-failed" text="Overdeck could not read the list of folders, so the folder of this issue is not shown." onRetry={onRetry} />;
  return <FolderBody key={folder.id} workspaceId={folder.id} terminal={terminal} />;
}

function FolderBody({ workspaceId, terminal }: { workspaceId: string; terminal: ReactNode }) {
  const { workspace, failed, refetch } = useWorkspaceDetail(workspaceId);
  const runSessionName = useRunSession(workspaceId);
  const openTimelapse = useOpenTimelapse();

  return (
    <div data-testid="folder-tab" className="@container min-w-0 space-y-[14px]">
      {workspace && workspace.isGitRepository !== false ? (
        <div className="flex justify-end">
          <button type="button" data-testid="folder-timelapse" className={BUTTON} onClick={() => openTimelapse(workspace)}>
            <History aria-hidden className="h-3.5 w-3.5" />Timelapse
          </button>
        </div>
      ) : null}
      {workspace ? (
        <WorkspaceActionBand
          workspaceId={workspaceId}
          kind={workspace.kind}
          issueId={workspace.issueId}
          isGitRepository={workspace.isGitRepository !== false}
          runCommand={workspace.runCommand ?? null}
          runCommandDefault={workspace.runCommandDefault ?? null}
          runCommandOptions={workspace.runCommandOptions ?? []}
          openInEditorConfigured={workspace.openInEditorConfigured === true}
          workspacePath={workspace.path}
          runSessionName={runSessionName}
          onRunSessionChange={(sessionName) => rememberRunSession(workspaceId, sessionName)}
          className=""
        />
      ) : failed ? (
        <ReadFailed testId="folder-detail-failed" text="Could not read this folder, so its git state and its app are not shown." onRetry={refetch} />
      ) : (
        <p className="text-[13px] text-muted-foreground">Loading the folder…</p>
      )}
      <div className="grid grid-cols-1 gap-[14px] @[900px]:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-[14px]">
          {/* Above the agent, so that the output stands under the button Run. It waits for the cards, which would push it down again. */}
          {runSessionName && (workspace || failed) ? (
            <div className={cn(TERMINAL_BOX, 'overflow-hidden rounded-md border border-border')}><WorkspaceRunTerminal workspaceId={workspaceId} /></div>
          ) : null}
          {terminal ? (
            <div data-testid="folder-agent-terminal" className={TERMINAL_BOX}>{terminal}</div>
          ) : (
            <p data-testid="folder-no-agent" className="rounded-md border border-dashed border-border px-4 py-3 text-[13px] text-muted-foreground">
              No agent works on this issue, so there is no agent terminal.
            </p>
          )}
        </div>
        <section aria-label="Notes" className="min-w-0 rounded-md border border-border bg-card p-3 [overflow-wrap:anywhere]">
          <WorkspaceMemory workspaceId={workspaceId} />
        </section>
      </div>
    </div>
  );
}
