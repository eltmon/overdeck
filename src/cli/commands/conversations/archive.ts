/**
 * `pan conversations archive <name>` and `pan conversations unarchive <name>` (PAN-5853).
 *
 * Archive and unarchive a conversation through the dashboard's
 * `POST /api/conversations/:name/archive` and `/unarchive` routes (scope
 * `operate`), the same doors as the dashboard's conversation menu. Archiving
 * stops the conversation's session; unarchiving restores the row and does not
 * restart it. `@<machine>/<name>` targets one on a linked machine.
 *
 * Exit codes: 0 done; 1 refused or the dashboard is down; 2 not found.
 */
import chalk from 'chalk';

import { exitCli } from '../../exit.js';
import { callDashboard, errorText, isDashboardUnreachable } from '../dashboard-call.js';

export interface ArchiveCliDeps {
  call: typeof callDashboard;
  log: (line: string) => void;
  error: (line: string) => void;
}

const defaultDeps: ArchiveCliDeps = {
  call: callDashboard,
  log: (line) => console.log(line),
  error: (line) => console.error(chalk.red(line)),
};

/** Archive (or unarchive) one conversation; resolves with the exit code. */
export async function setConversationArchived(
  name: string,
  archived: boolean,
  opts: { json?: boolean },
  overrides: Partial<ArchiveCliDeps> = {},
): Promise<number> {
  const deps = { ...defaultDeps, ...overrides };
  let response: Response;
  try {
    // `@<machine>/<name>` encodes to one segment; the linked-conversation proxy splits it.
    response = await deps.call(
      `/api/conversations/${encodeURIComponent(name)}/${archived ? 'archive' : 'unarchive'}`,
      { method: 'POST', body: {} },
    );
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    deps.error(`Error: the dashboard is not running (${(error as Error).message}). Start it with pan up.`);
    return 1;
  }
  if (!response.ok) {
    deps.error(`Error: ${await errorText(response)}`);
    return response.status === 404 ? 2 : 1;
  }
  const body: unknown = await response.json().catch(() => ({}));
  deps.log(opts.json ? JSON.stringify(body) : `${archived ? 'Archived' : 'Unarchived'} ${name}.`);
  return 0;
}

export async function archiveAction(name: string, opts: { json?: boolean }): Promise<void> {
  const code = await setConversationArchived(name, true, opts);
  if (code !== 0) await exitCli(code);
}

export async function unarchiveAction(name: string, opts: { json?: boolean }): Promise<void> {
  const code = await setConversationArchived(name, false, opts);
  if (code !== 0) await exitCli(code);
}
