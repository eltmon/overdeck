/**
 * PAN-7976: what a handoff checks about the successor's folder, and what it
 * reads from it. Git is optional: a handoff works in any existing folder.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { issueIdFromBranch } from '../webhook-handlers.js';

const execFileAsync = promisify(execFile);

/** Why the successor cannot start in this folder, or null when it is an existing folder. */
export async function missingFolderRefusal(cwd: string): Promise<string | null> {
  const isFolder = await stat(cwd).then((info) => info.isDirectory(), () => false);
  return isFolder ? null : `Handoff folder does not exist: ${cwd}. Pass --cwd with an existing folder.`;
}

/** The successor's session never came up, or its harness was gone when the first message was handed over. */
export function sessionEndedError(cwd: string, cause?: unknown): Error {
  const detail = cause === undefined ? '' : ` ${cause instanceof Error ? cause.message : String(cause)}`;
  return new Error(`The new session in ${cwd} ended at its start.${detail}`, { cause });
}

/** The issue named by the folder's branch; undefined without Git. */
export async function detectIssueIdFromBranch(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      env: await hostGitEnv(cwd),
      encoding: 'utf-8',
    });
    return issueIdFromBranch(stdout.trim()) ?? undefined;
  } catch {
    return undefined;
  }
}
