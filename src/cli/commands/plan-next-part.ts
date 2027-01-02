/**
 * pan plan next-part [id]
 *
 * A ticket goes on after a merged part: asks the dashboard to end the work session and to plan the
 * next part (POST /api/issues/:id/next-part). Every check and every step is the server's, because
 * this command dies with the pane of the work agent that runs it.
 */
import { dirname } from 'node:path';

import chalk from 'chalk';

import { getDashboardApiUrl } from '../../lib/config.js';
import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { issueIdFromWorkspacePath } from '../../lib/xbrief/io.js';
import { exitCli } from '../exit.js';

/** The issue whose workspace holds `cwd`, or null. */
export function issueOfWorkspace(cwd: string): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const issueId = issueIdFromWorkspacePath(dir);
    if (issueId) return issueId;
    if (dir === dirname(dir)) return null;
  }
}

export async function planNextPartCommand(id: string | undefined, options: { json?: boolean } = {}): Promise<void> {
  const fail = (error: string, body: Record<string, unknown> = {}): Promise<never> => {
    if (options.json) console.log(JSON.stringify({ success: false, error, ...body }));
    else console.error(chalk.red(`✗ ${error}`));
    return exitCli(1);
  };

  const issueId = (id ?? issueOfWorkspace(process.cwd()))?.toUpperCase();
  if (!issueId) return fail('This folder belongs to no issue workspace. Name the issue: pan plan next-part <id>');

  let response: Response;
  try {
    response = await dashboardFetch(`/api/issues/${encodeURIComponent(issueId)}/next-part`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: getDashboardApiUrl() },
      body: JSON.stringify({ callerAgentId: process.env.OVERDECK_AGENT_ID?.trim() || null }),
    });
  } catch (error) {
    return fail(`The dashboard did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) return fail(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`, body);

  if (options.json) console.log(JSON.stringify({ success: true, ...body }));
  else console.log(chalk.green(`✓ ${String(body.message)}`));
}
