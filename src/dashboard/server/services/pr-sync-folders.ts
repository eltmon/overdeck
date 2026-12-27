/**
 * What the pull-request sync knows about the folders of its conversations (PAN-7548).
 *
 * The sweep runs every minute over every conversation that is not archived, and most of their
 * folders are deleted workspaces. A folder's project is therefore found once and kept until
 * projects.yaml changes, and whether the folder exists is checked again every 15 minutes.
 */
import { existsSync } from 'node:fs';

import { forgeForProject } from '../../../lib/overdeck/derived-issue-state.js';
import { findProjectByPath, loadProjectsConfigSync, type ProjectConfig } from '../../../lib/projects.js';
import { yieldToEventLoop } from './activity-feed-projection.js';

/** A folder can come back (a workspace created again), so "gone" holds only this long. */
export const FOLDER_CHECK_INTERVAL_MS = 15 * 60_000;
/** Each new folder costs synchronous file reads; other work gets a turn after this many. */
const FOLDERS_PER_TURN = 50;

export interface SweepFolders {
  /** The registered GitHub project the folder belongs to, or null. */
  githubProjectOf(cwd: string): ProjectConfig | null;
  isGone(cwd: string): boolean;
}

/** By projects object: `loadProjectsConfigSync` returns the same one until projects.yaml changes. */
let projectsByFolder = new WeakMap<object, Map<string, ProjectConfig | null>>();
let checks = new Map<string, { gone: boolean; at: number }>();

function findGithubProject(cwd: string): ProjectConfig | null {
  const found = findProjectByPath(cwd);
  return found && forgeForProject(found.path) === 'github' ? found : null;
}

export async function readSweepFolders(cwds: ReadonlySet<string>, now: number): Promise<SweepFolders> {
  const config = loadProjectsConfigSync().projects;
  const projects = projectsByFolder.get(config) ?? new Map<string, ProjectConfig | null>();
  projectsByFolder.set(config, projects);
  const current = new Map<string, { gone: boolean; at: number }>();
  let read = 0;
  for (const cwd of cwds) {
    const known = checks.get(cwd);
    const checkDue = !known || now - known.at >= FOLDER_CHECK_INTERVAL_MS;
    if (checkDue || !projects.has(cwd)) {
      if (read > 0 && read % FOLDERS_PER_TURN === 0) await yieldToEventLoop();
      read += 1;
    }
    if (!projects.has(cwd)) projects.set(cwd, findGithubProject(cwd));
    current.set(cwd, checkDue ? { gone: !existsSync(cwd), at: now } : known);
  }
  checks = current;
  return {
    githubProjectOf: (cwd) => projects.get(cwd) ?? null,
    isGone: (cwd) => current.get(cwd)?.gone ?? false,
  };
}

export function resetSweepFolders(): void {
  projectsByFolder = new WeakMap();
  checks = new Map();
}
