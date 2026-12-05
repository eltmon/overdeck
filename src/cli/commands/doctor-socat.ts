// PAN-6073: the managed socat that agent isolation's Claude Code sandbox uses on Linux.

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-semgrep.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

import {
  managedSocatPath,
  readSocatVersion,
  SOCAT_VERSION,
  verifyManagedSocat,
  type SocatDeps,
} from '../../lib/isolation-prereqs/socat.js';

const NAME = 'socat (agent isolation)';

/** The managed socat's version and whether its sha256 matches the pin. No row off Linux. */
export async function checkManagedSocat(deps: SocatDeps = {}): Promise<CheckResult[]> {
  let verdict;
  try {
    verdict = await verifyManagedSocat(deps);
  } catch (error) {
    return [{ name: NAME, status: 'warn', message: `Could not read ${managedSocatPath(deps.home)}: ${error instanceof Error ? error.message : String(error)}`, fix: 'pan sync' }];
  }
  switch (verdict.state) {
    case 'not-needed':
      return [];
    case 'unsupported-arch':
      return [{ name: NAME, status: 'warn', message: `No Overdeck socat build for ${verdict.arch}`, fix: "Install socat with your distribution's package manager" }];
    case 'missing':
      return [{ name: NAME, status: 'warn', message: `socat ${SOCAT_VERSION} is not installed at ${verdict.path}`, fix: 'pan sync' }];
    case 'not-a-file':
      return [{
        name: NAME,
        status: 'warn',
        message: `${verdict.path} is not a regular file (a symlink or directory), so it is not trusted`,
        fix: 'pan sync replaces it with the pinned build',
      }];
    case 'mismatch':
      return [{
        name: NAME,
        status: 'warn',
        message: `${verdict.path} does not match the pinned checksum (sha256 ${verdict.actual}, expected ${verdict.expected})`,
        fix: 'pan sync replaces it with the pinned build',
      }];
    case 'verified': {
      const version = await readSocatVersion(verdict.path, deps);
      return [{
        name: NAME,
        status: 'ok',
        message: `${version ?? 'version unknown'} at ${verdict.path}, checksum matches the pin (sha256 ${verdict.sha256.slice(0, 12)}…)`,
      }];
    }
  }
}
