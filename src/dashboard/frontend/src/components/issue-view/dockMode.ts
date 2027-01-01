/** PAN-8026 (WI-4) — which message box an issue tab has at its bottom. */
import type { IssueTabEntryId, IssueTabView } from '../issue-detail/issueTabs';

export interface DockSession {
  /** It takes a message now, or as soon as it has started. */
  live: boolean;
  /** Another machine runs it. */
  elsewhere: boolean;
}

/**
 * - `none`: the tab has its own input (the transcript's message box, the terminal; also the live terminal in Folder,
 *   which is absent when the folder list failed).
 * - `session`: the message box of the shown session.
 * - `first`: a message starts a new conversation about the issue.
 * - `elsewhere`: a line that says where the session runs.
 */
export type DockMode = 'none' | 'session' | 'first' | 'elsewhere';

export function dockMode(
  entry: IssueTabEntryId | null,
  view: IssueTabView | null,
  session: DockSession | null,
  folderFailed = false,
): DockMode {
  if (!session) return 'first';
  if (entry === 'session' && (view === 'conversation' || view === 'terminal')) return 'none';
  if (session.elsewhere) return 'elsewhere';
  if (entry === 'folder' && session.live && !folderFailed) return 'none';
  return session.live ? 'session' : 'first';
}
