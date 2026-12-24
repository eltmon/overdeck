/**
 * The clear error for a dashboard whose files changed under it (PAN-7119 D-10).
 *
 * When `npx`, `npm install -g` or a connect-runtime update replaces the files
 * a running dashboard started from, its content-hashed lazy chunks are gone
 * and every first-time `import()` fails with ERR_MODULE_NOT_FOUND. A request
 * then used to answer a bare HTTP 500 that named neither the cause nor the
 * fix. These helpers name both: the HTTP middleware
 * (`dashboard/server/deployment-coherence-layer.ts`) for API requests, and
 * `startFailureMessage` for background conversation starts and forks.
 *
 * Imports only Node built-ins and `../paths.js`, so it still loads after the
 * chunks are gone.
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { packageRoot } from '../paths.js';

export const DASHBOARD_FILES_CHANGED_CODE = 'dashboard-files-changed';

const CAUSE = "The dashboard's files were replaced on disk after it started, so it can no longer load the code for this request.";
const MAX_CAUSE_DEPTH = 5;

/** The cause and the fix, for the API error body and stored start failures. */
export function dashboardFilesChangedMessage(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OVERDECK_MODE === 'desktop') return `${CAUSE} Quit and reopen the Overdeck app to fix it.`;
  return `${CAUSE} Restart the dashboard to fix it: run "pan restart", or "npx --yes @overdeck/core@latest restart" `
    + 'if pan is not installed. A restart that an agent starts waits for the operator\'s approval.';
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The file a module-not-found error names: its `url` (set by Node), else the first quoted path in its message. */
function missingPath(error: { url?: unknown; message?: unknown }): string | null {
  if (typeof error.url === 'string' && error.url.startsWith('file:')) {
    try {
      return fileURLToPath(error.url);
    } catch {
      return null;
    }
  }
  if (typeof error.message !== 'string') return null;
  const quoted = /['"]([^'"]+)['"]/.exec(error.message)?.[1];
  if (!quoted) return null;
  if (quoted.startsWith('file:')) {
    try {
      return fileURLToPath(quoted);
    } catch {
      return null;
    }
  }
  return isAbsolute(quoted) ? quoted : null;
}

/**
 * True when `error` (or one of its causes, up to 5 levels) is a failed import
 * of a file under `<root>/dist/`: one of this package's own chunks, not a
 * missing npm dependency.
 */
export function isMissingOwnChunk(error: unknown, root: string = packageRoot): boolean {
  const dist = resolve(root, 'dist');
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null; depth++) {
    const candidate = current as { code?: unknown; url?: unknown; message?: unknown; cause?: unknown };
    if (candidate.code === 'ERR_MODULE_NOT_FOUND') {
      const path = missingPath(candidate);
      if (path !== null && isInside(resolve(path), dist)) return true;
    }
    current = candidate.cause;
  }
  return false;
}

/** What to store for a failed background start: the clear message for a missing own chunk, else the error's own text. */
export function startFailureMessage(error: unknown): string {
  if (isMissingOwnChunk(error)) return dashboardFilesChangedMessage();
  return error instanceof Error ? error.message : String(error);
}
