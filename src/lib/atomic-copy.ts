/**
 * Atomic file replace for files other processes may be running or reading
 * (PAN-6029). Hook scripts in ~/.overdeck/bin are executed by every Claude
 * Code session on the host; an in-place copyFileSync truncates the live file,
 * so a hook that starts mid-copy reads a partial script. Writing a temp file
 * in the same directory and renaming it over the target swaps the directory
 * entry in one step: readers see the whole old file or the whole new file.
 *
 * Synchronous callers: syncHooks (sync-hooks.ts), provisionClaudeHooks
 * (claude-hooks-provision.ts), setupHooksCommand (cli/commands/setup/hooks.ts).
 * scripts/postinstall.mjs cannot import this (it runs before any build) and
 * keeps its own copy of the same steps.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function copyFileAtomicSync(source: string, target: string, mode: number): void {
  const tmp = join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    copyFileSync(source, tmp);
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
