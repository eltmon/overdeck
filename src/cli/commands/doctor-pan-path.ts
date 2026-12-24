/**
 * PAN-2630/PAN-7056: `pan install`/`pan sync`/`pan up`/`pan serve` (re)write a
 * `pan`/`overdeck` exec shim to `<OVERDECK_HOME>/cli-bin` and append a
 * guarded PATH line to a startup file (`../../lib/pan-shell-path.js`). This
 * check reads both: it ignores a temporary `npx`/npm-run `node_modules/.bin`
 * PATH entry, and treats a startup line as the fix even before the current
 * shell has re-sourced it. A missing shell PATH entry is advisory, not a
 * doctor failure — agents get `pan` from the launcher's own shim write.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { findExecutableOnPath, panCliShimDir } from '../../lib/pan-cli-shim.js';
import { findPanPathLine, manualPathLine, persistentPathEnv } from '../../lib/pan-shell-path.js';

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-cli-generation.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export async function checkPanOnPath(deps: {
  pathEnv?: string;
  find?: typeof findExecutableOnPath;
  shimDir?: string;
  findLine?: typeof findPanPathLine;
  home?: string;
} = {}): Promise<CheckResult> {
  const pathEnv = deps.pathEnv ?? process.env.PATH;
  const find = deps.find ?? findExecutableOnPath;
  const shimDir = deps.shimDir ?? panCliShimDir();
  const findLine = deps.findLine ?? findPanPathLine;
  const home = deps.home ?? homedir();
  const shimPath = join(shimDir, 'pan');
  // A startup line only ever adds the default `<home>/.overdeck/cli-bin`
  // (ensurePanOnShellPath writes nowhere for any other OVERDECK_HOME), so a
  // non-default shimDir must never be credited with a line that in fact
  // points at a different, unrelated shim directory.
  const isDefaultShimDir = shimDir === join(home, '.overdeck', 'cli-bin');

  const resolved = find('pan', persistentPathEnv(pathEnv));
  if (resolved !== null && resolved !== shimPath) {
    return { name: 'pan on PATH', status: 'ok', message: resolved };
  }

  if (isDefaultShimDir && find('pan', shimDir) !== null) {
    const line = await findLine({ home });
    if (line !== null && line.active) {
      const suffix = resolved === null ? '; open a new terminal to use it' : '';
      return {
        name: 'pan on PATH',
        status: 'ok',
        message: `${shimPath} (Overdeck shim, added to PATH in ${line.file})${suffix}`,
      };
    }
  }

  if (resolved === shimPath) {
    return { name: 'pan on PATH', status: 'ok', message: `${shimPath} (Overdeck shim)` };
  }

  const temporary = find('pan', pathEnv);
  const temporarySuffix = temporary !== null ? `; this run found only the temporary copy at ${temporary}` : '';
  return {
    name: 'pan on PATH',
    status: 'warn',
    message: `pan is not on PATH in your shell (agents get it from ${shimDir})${temporarySuffix}`,
    fix: `Run npx @overdeck/core install, which adds it, or npm install -g @overdeck/core, or npm link inside your Overdeck checkout after npm run build, or add ${manualPathLine(shimDir)} to your shell's startup file`,
  };
}
