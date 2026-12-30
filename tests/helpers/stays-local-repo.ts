/**
 * PAN-8021: real repositories whose remote must never be reached. The remote is `marker::x`, so Git would start the
 * program `git-remote-marker`, which leaves a file. `makeMarkerBin` puts that program into a folder for `PATH`.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MarkerBin {
  /** Goes first on `PATH`. */
  dir: string;
  /** The calls of each program, one line each, in order. */
  calls(program: string): string[];
}

/** `programs` maps a program to the shell lines it runs after it has noted its call. */
export function makeMarkerBin(dir: string, programs: Record<string, string> = {}): MarkerBin {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries({ 'git-remote-marker': 'exit 1', ...programs })) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "$*" >> '${join(dir, `${name}.calls`)}'\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return {
    dir,
    calls: (program) => {
      const file = join(dir, `${program}.calls`);
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    },
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Writes and commits one file, and returns the commit. */
export function commitFile(dir: string, path: string, content: string, message = path): string {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A repository with one commit on `main`, and `remote` as its origin when given. */
export function makeRepo(dir: string, remote?: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  commitFile(dir, 'README.md', 'hello\n');
  return dir;
}
