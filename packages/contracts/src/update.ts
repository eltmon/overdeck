export const OVERDECK_DASHBOARD_PROTOCOL_VERSION = 1;
export const OVERDECK_AGENT_PROTOCOL_VERSION = 1;

export type UpdateChannel = 'stable' | 'canary';
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'ready'
  | 'error';
export type UpdateInstallMode = 'desktop' | 'npm-global' | 'development';
export type UpdateCompatibility = 'compatible' | 'active-agents-block' | 'unknown';

export interface UpdateSnapshot {
  phase: UpdatePhase;
  installMode: UpdateInstallMode;
  channel: UpdateChannel;
  currentVersion: string;
  targetVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  progressPercent: number | null;
  error: string | null;
  lastCheckedAt: string | null;
  compatibility: UpdateCompatibility;
  currentDashboardProtocol: number;
  currentAgentProtocol: number;
  targetDashboardProtocol: number | null;
  targetAgentProtocol: number | null;
}

function parseVersion(version: string): { core: number[]; prerelease: Array<number | string> } {
  const [coreText, prereleaseText = ''] = version.replace(/^v/, '').split('-', 2);
  return {
    core: coreText.split('.').map((part) => Number.parseInt(part, 10) || 0),
    prerelease: prereleaseText ? prereleaseText.split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part) : [],
  };
}

export function isVersionNewer(candidate: string, current: string): boolean {
  if (current === 'unknown') return true;
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let index = 0; index < 3; index += 1) {
    if ((a.core[index] ?? 0) !== (b.core[index] ?? 0)) return (a.core[index] ?? 0) > (b.core[index] ?? 0);
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length > 0 && a.prerelease.length === 0;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const av = a.prerelease[index];
    const bv = b.prerelease[index];
    if (av === bv) continue;
    if (av === undefined) return false;
    if (bv === undefined) return true;
    if (typeof av === 'number' && typeof bv === 'string') return true;
    if (typeof av === 'string' && typeof bv === 'number') return false;
    return av > bv;
  }
  return false;
}

/**
 * The newer version an updater last found, or null (PAN-7787). The phase does
 * not matter: while a check runs, and after a failed one, the last finding stands.
 */
export function knownNewerVersion(snapshot: UpdateSnapshot): string | null {
  const { targetVersion, currentVersion } = snapshot;
  return targetVersion && isVersionNewer(targetVersion, currentVersion) ? targetVersion : null;
}
