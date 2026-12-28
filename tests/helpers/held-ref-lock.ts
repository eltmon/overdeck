/**
 * PAN-7775: the lock of a ref, held as by another git that runs in the same clone. It is let go once a git was refused for it,
 * and not after a time: on a slow machine the time could be over before git comes, and the test would show nothing.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface HeldRefLock {
  /** Whether a git was refused, and so the lock is gone. */
  wasRefused(): boolean;
  /** Puts the `PATH` back. */
  end(): void;
}

/** `gitDir` is the common one, which all worktrees of the clone share. A `git` at the front of `PATH` sees the refusal. */
export function holdRefLock(gitDir: string, ref: string): HeldRefLock {
  const lock = join(gitDir, `${ref}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  const bin = mkdtempSync(join(tmpdir(), 'held-ref-lock-'));
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${quoted(real)} "$@"\ncode=$?\n[ "$code" -ne 0 ] && [ "$1" = fetch ] && rm -f ${quoted(lock)}\nexit "$code"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  return {
    wasRefused: () => !existsSync(lock),
    end: () => {
      process.env.PATH = path;
      rmSync(lock, { force: true });
      rmSync(bin, { recursive: true, force: true });
    },
  };
}
