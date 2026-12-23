/**
 * PAN-7056: the shared printer for `PanShellPathResult` (`../lib/pan-shell-path.js`)
 * and the launch-time step `pan up`/`pan serve` run so a fresh terminal can
 * find `pan`. NFR-1: never throws. NFR-2: silent when `pan` is already
 * reachable or already configured.
 */
import chalk from 'chalk';
import { homedir } from 'node:os';

import { ensurePanOnShellPath, type PanShellPathResult } from '../lib/pan-shell-path.js';
import { writePanCliShims } from '../lib/pan-cli-shim.js';

function tildify(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Prints for `added` and `manual`; silent for every other status. */
export function logPanShellPath(result: PanShellPathResult, log: (line: string) => void): void {
  if (result.status === 'added') {
    const files = result.files.map(tildify).join(' and ');
    log(chalk.green(`✓ Added pan to your PATH in ${files}. Open a new terminal to use it.`));
    return;
  }
  if (result.status === 'manual') {
    log(chalk.yellow(`pan is not on your PATH (${result.reason}). Add this to your shell's startup file: ${result.line}`));
  }
}

/** Launch-time step for `pan up` and `pan serve`: write the shim, then make it reachable. Never throws. */
export async function ensurePanCommandForLaunch(deps: {
  write?: typeof writePanCliShims;
  ensurePath?: typeof ensurePanOnShellPath;
  log?: (line: string) => void;
} = {}): Promise<void> {
  const write = deps.write ?? writePanCliShims;
  const ensurePath = deps.ensurePath ?? ensurePanOnShellPath;
  const log = deps.log ?? ((line: string) => console.log(line));

  try {
    const written = await write();
    if (written.status !== 'written') {
      const reason = written.status === 'missing-bundle' ? `CLI bundle missing at ${written.bundle}` : written.message;
      log(chalk.yellow(`pan shim not written: ${reason}`));
      return;
    }
    logPanShellPath(await ensurePath(), log);
  } catch (err) {
    log(chalk.yellow(`pan PATH setup failed: ${err instanceof Error ? err.message : String(err)}`));
  }
}
