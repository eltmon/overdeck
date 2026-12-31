/**
 * PAN-5754 / PAN-6073 test fixtures: stand-in sandbox binaries and Overdeck's managed socat.
 *
 * A launch never uses a binary, or prepends a directory, in a root the agent can write, and its
 * policy lets the agent write `/tmp`. So `trustedBinDir` and `homeOutsideTmp` make their
 * directories under the repository's `node_modules/.cache`, not the system temp dir.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { sha256Hex, socatPathEntry } from '../../isolation-prereqs/socat.js';
import type { SocatDeps } from '../../isolation-prereqs/socat.js';

export const SOCAT_BYTES = new TextEncoder().encode('#!/bin/sh\necho managed-socat\n');

/** Write `#!/bin/sh` stand-ins for `names` into `dir` (0755, dir 0755). */
export function writeBinaries(dir: string, names: readonly string[], label = dir): void {
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  for (const name of names) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho ${label}/${name}\n`);
    chmodSync(join(dir, name), 0o755);
  }
}

/** A directory outside every root an isolated agent can write, holding `names` (real path); remove it with `removeDir`. */
export function trustedBinDir(names: readonly string[]): string {
  const parent = join(process.cwd(), 'node_modules', '.cache');
  mkdirSync(parent, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(parent, 'pan-5754-sandbox-bin-')));
  writeBinaries(dir, names);
  return dir;
}

/**
 * A test Overdeck home outside `/tmp`, real path; remove it with `removeDir`. It holds only a managed
 * Node, because the Node of a CI runner can lie in a directory that every user can write.
 */
export function homeOutsideTmp(): string {
  const home = trustedBinDir([]);
  writeBinaries(join(home, 'tools', 'bin'), [process.platform === 'win32' ? 'node.exe' : 'node']);
  return home;
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Socat seams pinned to `SOCAT_BYTES`; `download` answers the install's fetch (a failure by default). */
export function socatDeps(home: string, download: Uint8Array | null = null): SocatDeps {
  const pin = sha256Hex(SOCAT_BYTES);
  return {
    home,
    arch: 'x64',
    pins: { x86_64: pin, aarch64: pin },
    fetchImpl: (async () => (download ? new Response(new Uint8Array(download)) : new Response('gone', { status: 404 }))) as unknown as typeof fetch,
  };
}

/** Put the pinned socat at `<home>/bin/isolation/socat`, as `pan install` does. */
export function installManagedSocat(home: string): string {
  const dir = socatPathEntry(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'socat'), SOCAT_BYTES);
  chmodSync(join(dir, 'socat'), 0o755);
  return join(dir, 'socat');
}
