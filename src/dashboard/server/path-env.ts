/**
 * PAN-2593: children must resolve the same Node this server runs on.
 *
 * `pan up` launches the server with an explicit Node 22 binary, but the process
 * PATH can be bare system dirs — so every spawned child (verification-gate
 * npm/typecheck, git hooks, build steps) resolved /usr/bin/node (v18) and
 * modern-Node tooling (rolldown's util.styleText) failed with confusing,
 * workspace-dependent errors.
 *
 * Side-effect module: prepend the running binary's directory to PATH. Imported
 * FIRST in main.ts so it runs before any other imported module can shell out
 * (ESM import order). Idempotent.
 *
 * PAN-5754: it also applies the git guard (`applyGitRepoExecGuard`), so every git the dashboard
 * and its children run ignores a repository's hooks and fsmonitor command. Terminal panes drop
 * it (`buildPaneServerEnv`).
 *
 * PAN-6557: on macOS it appends Homebrew's bin directories, so a tool Homebrew installs is usable
 * by name however the server was started.
 *
 * PAN-7253: it drops the server's own malloc setting, which the C library has read by now.
 *
 * PAN-7850: it applies this home's access (`applyUserAccess`), so no module sees a token this dashboard
 * may not use. The Deacon child inherits the result.
 */
import { dirname, delimiter } from 'node:path';

import { applyUserAccess } from '../../lib/env-loader.js';
import { applyGitRepoExecGuard } from '../../lib/git-repo-exec-guard.js';
import { withHomebrewDirs } from '../../lib/homebrew-path.js';
import { dropServerMallocEnv } from '../../lib/server-malloc-env.js';

applyGitRepoExecGuard(process.env);
dropServerMallocEnv(process.env);
applyUserAccess(process.env);

const execDir = dirname(process.execPath);
const parts = (process.env.PATH ?? '').split(delimiter);
if (!parts.includes(execDir)) {
  process.env.PATH = execDir + delimiter + (process.env.PATH ?? '');
}
process.env.PATH = withHomebrewDirs(process.env.PATH ?? '');
