/** PAN-7130: archive an issue's registry row once its folder is gone. Archive, never delete: the row owns the issue's memory home. */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { getWorkspaceForIssue } from './resolver.js';
import { archiveWorkspace } from './writer.js';

/**
 * The archived row's name, or null when there is no row, its folder still
 * exists, or its folder's parent is also missing — an unmounted disk must
 * not read as the folder being gone, the same guard the boot-time sweep
 * uses (`archiveDeadIssueWorkspaces`). Never throws.
 */
export async function retireIssueWorkspaceRow(issueId: string): Promise<string | null> {
  try {
    const row = getWorkspaceForIssue(issueId.toUpperCase());
    if (!row || existsSync(row.path) || !existsSync(dirname(row.path))) return null;
    await archiveWorkspace(row.id);
    return row.name;
  } catch {
    return null;
  }
}
