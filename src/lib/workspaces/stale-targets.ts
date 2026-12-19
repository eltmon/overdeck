/**
 * Stale project-target detection and formatting (PAN-6697).
 *
 * Read-only: this module only reads target rows and the filesystem, and
 * formats the CLI command that would remove a stale row. It never deletes
 * anything — removal goes through removeProjectTarget (writer.ts).
 */
import { statSync } from 'node:fs';
import { listProjectTargets } from './resolver.js';
import type { ProjectTargetRow } from './types.js';

export interface StaleProjectTarget {
  projectKey: string;
  path: string;
  isPrimary: boolean;
}

/** True when `path` exists and is a directory. Any path whose parent is not a directory (ENOTDIR) or is missing (ENOENT) is reported false; an unknown error is not treated as stale. */
export function targetDirectoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    return true;
  }
}

export interface StaleTargetDeps {
  listTargets?: (projectKey: string) => ProjectTargetRow[];
  exists?: (path: string) => boolean;
}

/** Targets whose directory no longer exists, in project order then listTargets order. */
export function findStaleProjectTargets(
  projectKeys: readonly string[],
  deps: StaleTargetDeps = {},
): StaleProjectTarget[] {
  const listTargets = deps.listTargets ?? listProjectTargets;
  const exists = deps.exists ?? targetDirectoryExists;
  const stale: StaleProjectTarget[] = [];
  for (const projectKey of projectKeys) {
    for (const target of listTargets(projectKey)) {
      if (!exists(target.path)) {
        stale.push({ projectKey, path: target.path, isPrimary: target.isPrimary });
      }
    }
  }
  return stale;
}

const SAFE_PATH_CHARS = /^[A-Za-z0-9_@%+=:,./-]+$/;

function shellQuote(path: string): string {
  if (SAFE_PATH_CHARS.test(path)) {
    return path;
  }
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/** The `pan project remove-target` command that would drop one stale row. */
export function formatRemoveTargetCommand(projectKey: string, path: string, isPrimary: boolean): string {
  const command = `pan project remove-target ${projectKey} --path ${shellQuote(path)}`;
  return isPrimary ? `${command} --primary` : command;
}

/** Reads target rows and remembers listTargets's first thrown error, so later calls return [] without retrying it. */
export function createTargetReader(listTargets: (projectKey: string) => ProjectTargetRow[] = listProjectTargets): {
  read(projectKey: string): ProjectTargetRow[];
  error(): string | null;
} {
  let errorMessage: string | null = null;
  let failed = false;
  return {
    read(projectKey: string): ProjectTargetRow[] {
      if (failed) {
        return [];
      }
      try {
        return listTargets(projectKey);
      } catch (error) {
        failed = true;
        errorMessage = error instanceof Error ? error.message : String(error);
        return [];
      }
    },
    error(): string | null {
      return errorMessage;
    },
  };
}
