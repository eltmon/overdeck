/**
 * PAN-5754 D-12: Claude Code's Linux sandbox needs `bwrap` (package `bubblewrap`) and `socat`.
 * An isolated Claude Code launch without them is refused, so every surface that reports it — the
 * launch refusal, `pan doctor`, and the up-front warning in `pan install` / `pan sync` — names the
 * missing binaries, the exact install command for this distribution, and the escape hatch.
 */
import { readFile } from 'node:fs/promises';

import type { YamlConfig } from '../config-yaml/schema.js';
import { resolveHostTool } from '../host-tools.js';
import { readAgentIsolationConfig } from './config.js';

export const CLAUDE_SANDBOX_PREREQUISITES = ['bwrap', 'socat'] as const;
export type SandboxPrerequisite = (typeof CLAUDE_SANDBOX_PREREQUISITES)[number];

/** The package that provides each binary (the same name on every supported distribution). */
const PACKAGE_OF: Record<SandboxPrerequisite, string> = { bwrap: 'bubblewrap', socat: 'socat' };

export const ISOLATION_ESCAPE_HATCH = 'or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated';

export interface SandboxPrerequisiteDeps {
  platform?: NodeJS.Platform;
  /** Resolves a binary on PATH, or null. Defaults to the cached `resolveHostTool` lookup. */
  which?: (binary: SandboxPrerequisite) => Promise<string | null>;
  /** The text of /etc/os-release; defaults to reading it (null when unreadable). */
  osRelease?: () => Promise<string | null>;
}

/** The binaries Claude Code's sandbox needs that are missing (always `[]` off Linux). */
export async function missingClaudeSandboxPrerequisites(deps: SandboxPrerequisiteDeps = {}): Promise<SandboxPrerequisite[]> {
  if ((deps.platform ?? process.platform) !== 'linux') return [];
  const which = deps.which ?? (async (binary: SandboxPrerequisite) => resolveHostTool(binary));
  const found = await Promise.all(CLAUDE_SANDBOX_PREREQUISITES.map(async (binary) => ((await which(binary)) ? null : binary)));
  return found.filter((binary): binary is SandboxPrerequisite => binary !== null);
}

/** The distribution family from /etc/os-release (`ID` then `ID_LIKE`), lower case. */
export function osReleaseFamilies(text: string | null): string[] {
  if (!text) return [];
  const field = (name: string) => /^(\w+)=(.*)$/m.exec(text.split('\n').find((line) => line.startsWith(`${name}=`)) ?? '')?.[2]?.replace(/^["']|["']$/g, '') ?? '';
  return [field('ID'), ...field('ID_LIKE').split(/\s+/)].map((id) => id.toLowerCase()).filter(Boolean);
}

/** The exact command that installs `missing` on this distribution, or a generic instruction. */
export function sandboxInstallCommand(missing: readonly SandboxPrerequisite[], osRelease: string | null): string {
  const packages = (missing.length > 0 ? missing : CLAUDE_SANDBOX_PREREQUISITES).map((binary) => PACKAGE_OF[binary]).join(' ');
  const families = osReleaseFamilies(osRelease);
  const has = (...ids: string[]) => ids.some((id) => families.includes(id));
  if (has('debian', 'ubuntu')) return `sudo apt-get install ${packages}`;
  if (has('fedora', 'rhel', 'centos')) return `sudo dnf install ${packages}`;
  if (has('arch', 'manjaro')) return `sudo pacman -S ${packages}`;
  if (has('suse', 'opensuse', 'opensuse-leap', 'opensuse-tumbleweed', 'sles')) return `sudo zypper install ${packages}`;
  if (has('alpine')) return `sudo apk add ${packages}`;
  return `install ${packages} with your distribution's package manager`;
}

async function readOsRelease(): Promise<string | null> {
  return readFile('/etc/os-release', 'utf8').catch(() => null);
}

export interface SandboxPrerequisiteReport {
  missing: SandboxPrerequisite[];
  /** The install command for the missing binaries; null when nothing is missing. */
  installCommand: string | null;
}

export async function checkClaudeSandboxPrerequisites(deps: SandboxPrerequisiteDeps = {}): Promise<SandboxPrerequisiteReport> {
  const missing = await missingClaudeSandboxPrerequisites(deps);
  if (missing.length === 0) return { missing, installCommand: null };
  return { missing, installCommand: sandboxInstallCommand(missing, await (deps.osRelease ?? readOsRelease)()) };
}

/** The launch refusal: the missing binaries, the install command and the escape hatch. */
export function claudeSandboxUnavailableMessage(report: SandboxPrerequisiteReport): string {
  return `agent isolation: Claude Code sandbox unavailable (missing: ${report.missing.join(', ')}). `
    + `Install with: ${report.installCommand ?? sandboxInstallCommand(report.missing, null)}, ${ISOLATION_ESCAPE_HATCH}`;
}

/**
 * The up-front warning `pan install` and `pan sync` print when agent isolation is on and Claude
 * Code's sandbox prerequisites are missing, or null. Without them every isolated Claude Code agent
 * is refused at launch, so this says so before any agent is started.
 */
export async function isolationPrerequisiteWarning(deps: SandboxPrerequisiteDeps & { config?: YamlConfig | null } = {}): Promise<string | null> {
  let enabled: boolean;
  try {
    enabled = readAgentIsolationConfig(deps.config === undefined ? undefined : deps.config, () => undefined).enabled;
  } catch {
    enabled = true;
  }
  if (!enabled) return null;
  const report = await checkClaudeSandboxPrerequisites(deps);
  if (report.missing.length === 0) return null;
  return `Agent isolation is on, but Claude Code's sandbox needs ${report.missing.join(' and ')}, which ${report.missing.length === 1 ? 'is' : 'are'} not installed. `
    + `Every isolated Claude Code agent (work, review, test, plan and the other pipeline roles) will be refused at launch until you run: ${report.installCommand}. `
    + `To run agents unisolated instead, set agents.isolation.enabled: false in ~/.overdeck/config.yaml.`;
}
