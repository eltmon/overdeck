/** PAN-7130: archive an issue's registry row once its folder is gone. Archive, never delete: the row owns the issue's memory home. */
import { existsSync } from 'node:fs';
import { getWorkspaceForIssue } from './resolver.js';
import { archiveWorkspace } from './writer.js';

/** The archived row's name, or null when there is no row or its folder still exists. Never throws. */
export async function retireIssueWorkspaceRow(issueId: string): Promise<string | null> {
  try {
    const row = getWorkspaceForIssue(issueId.toUpperCase());
    if (!row || existsSync(row.path)) return null;
    await archiveWorkspace(row.id);
    return row.name;
  } catch {
    return null;
  }
}
