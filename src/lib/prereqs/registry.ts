/**
 * Lazy prerequisite registry — maps features to required tools and provides
 * per-tool check / install functions so the UI can prompt inline instead of
 * requiring a heavy `pan install` step before first use.
 */

import { exec, execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import chalk from "chalk";
import { Effect } from "effect";
import { detectPlatform } from "../platform.js";
import { loadConfigSync } from "../config-yaml.js";
import { ensureManagedTool, managedToolUsable, type InstallableTool } from "../managed-tools/install.js";
import { ensureJqInstalled, jqAvailable, jqUsable, probeJq } from "./jq.js";
import { ensureSemgrepInstalled, managedSemgrepPath, readSemgrepVersion, SEMGREP_VERSION } from "../semgrep/install.js";
import { hostTerminalBackendName } from "../terminal-backends/select.js";
import type { TerminalBackendName } from "../terminal-backends/types.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export const PREREQ_REGISTRY = {
  addGitHubProject: ["gh"],
  addGitLabProject: ["glab"],
  spawnAgent: ["tmux"],
  openInteractiveTerminal: ["ttyd"],
  enableHttps: ["mkcert", "docker", "traefik"],
  runClaudeCodeHooks: ["jq"],
  useClaudeCodeRoutedAgents: [],
  useOxAgents: ["ox"],
  useSemgrep: ["semgrep"],
} as const;

export type PrereqFeature = keyof typeof PREREQ_REGISTRY;
export type PrereqTool = (typeof PREREQ_REGISTRY)[PrereqFeature][number];

/** Tools that have built-in auto-install support in the registry. */
export const INSTALLABLE_TOOLS: readonly PrereqTool[] = [
  "tmux",
  "gh",
  "glab",
  "ttyd",
  "mkcert",
  "jq",
  "ox",
  "semgrep",
];

async function checkCommand(cmd: string, args: string[] = ["--version"]): Promise<boolean> {
  try {
    await execFileAsync(cmd, args, { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export type LinuxPackageManager = "pacman" | "dnf" | "zypper" | "apk" | "apt-get";
type CommandAvailable = (command: string) => Promise<boolean>;

const LINUX_PACKAGE_MANAGERS: readonly LinuxPackageManager[] = [
  "pacman",
  "dnf",
  "zypper",
  "apk",
  "apt-get",
];

export async function detectLinuxPackageManager(
  commandAvailable: CommandAvailable = checkCommand,
): Promise<LinuxPackageManager | null> {
  for (const packageManager of LINUX_PACKAGE_MANAGERS) {
    if (await commandAvailable(packageManager)) return packageManager;
  }
  return null;
}

/** Only bubblewrap still comes from the distribution: it needs an AppArmor profile that root owns. */
export function getLinuxInstallCommand(
  tool: "bubblewrap",
  packageManager: LinuxPackageManager,
): string {
  switch (packageManager) {
    case "pacman":
      return `sudo pacman -S --noconfirm ${tool}`;
    case "dnf":
      return `sudo dnf install -y ${tool}`;
    case "zypper":
      return `sudo zypper install -y ${tool}`;
    case "apk":
      return `sudo apk add ${tool}`;
    case "apt-get":
      return `sudo apt-get update && sudo apt-get install -y ${tool}`;
  }
}

export async function isToolInstalled(tool: PrereqTool): Promise<boolean> {
  if (tool === "docker") {
    return checkCommand("docker", ["info"]);
  }
  if (tool === "traefik") {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["inspect", "--format", "{{.State.Running}}", "overdeck-traefik"],
        { timeout: 10_000 },
      );
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }
  if (tool === "ttyd") {
    return (
      await checkCommand("ttyd", ["--version"]) || existsSync(join(homedir(), "bin", "ttyd"))
    );
  }
  if (tool === "tmux") {
    // tmux has no --version; it only accepts -V (and exits 1 on --version).
    return checkCommand("tmux", ["-V"]);
  }
  if (tool === "semgrep") {
    // PAN-4585 (FR-1): no probe while the feature is off.
    if (!loadConfigSync().config.security.semgrep.enabled) return false;
    // The managed binary is ~/.overdeck/bin/semgrep, not a PATH entry.
    return (await readSemgrepVersion(managedSemgrepPath())) === SEMGREP_VERSION;
  }
  if (tool === "jq") return jqAvailable(await probeJq());
  return checkCommand(tool);
}

export interface InstallResult {
  tool: PrereqTool;
  success: boolean;
  message: string;
}

/** Install a single tool. Returns a result object (never throws). */
export async function installTool(tool: PrereqTool): Promise<InstallResult> {
  try {
    switch (tool) {
      case "tmux":
      case "gh":
      case "glab":
      case "ttyd":
        return await installManaged(tool);
      case "mkcert":
        return await installMkcert();
      case "jq":
        return await installJq();
      case "ox":
        return await installOx();
      case "semgrep":
        return await installSemgrep();
      default:
        return {
          tool,
          success: false,
          message: `Auto-install not available for ${tool}. Install it manually.`,
        };
    }
  } catch (error) {
    return {
      tool,
      success: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface EnsureHostToolsDeps {
  /** Test seam; production reads the host backend. */
  readonly backend?: TerminalBackendName;
  readonly platform?: NodeJS.Platform;
}

/**
 * Boot-time host-tool step for `pan up`. tmux is required only under the tmux backend: there a failed
 * install exits the process. Under Herdr only plain terminals and sign-in need it, and the dashboard
 * installs it when it starts (PAN-8103), so nothing is downloaded here. jq is best-effort. Windows uses
 * neither tool (PAN-8131).
 */
export async function ensureHostTools(deps: EnsureHostToolsDeps = {}): Promise<void> {
  if ((deps.platform ?? process.platform) === "win32") return;
  const backend = deps.backend ?? (await hostTerminalBackendName());
  for (const tool of ["tmux", "jq"] as const) {
    if (tool === "tmux" && backend !== "tmux") continue;
    if (await isToolInstalled(tool)) continue;
    console.log(chalk.yellow(`  ${tool} not found. Installing...`));
    const result = await installTool(tool);
    if (result.success) {
      console.log(chalk.green(`  ✓ ${result.message}`));
      continue;
    }
    if (tool === "tmux") {
      console.error(chalk.red(`  ✗ Failed to install tmux: ${result.message}`));
      process.exit(1);
    }
    console.error(chalk.yellow(`  ⚠ Failed to install jq: ${result.message}`));
  }
}

// ─── Per-tool installers ──────────────────────────────────────────────────────

async function installManaged(tool: Exclude<PrereqTool & InstallableTool, "jq">): Promise<InstallResult> {
  const result = await ensureManagedTool(tool);
  return { tool, success: managedToolUsable(result), message: result.message };
}

async function installMkcert(): Promise<InstallResult> {
  const result = await ensureManagedTool("mkcert");
  if (!managedToolUsable(result)) return { tool: "mkcert", success: false, message: result.message };
  await execFileAsync(result.path, ["-install"], { timeout: 30_000 });
  return { tool: "mkcert", success: true, message: `${result.message} Its CA is set up.` };
}

async function installJq(): Promise<InstallResult> {
  const outcome = await ensureJqInstalled();
  return { tool: "jq", success: jqUsable(outcome), message: outcome.fix ? `${outcome.message} — ${outcome.fix}` : outcome.message };
}

async function installOx(): Promise<InstallResult> {
  const plat = await Effect.runPromise(detectPlatform());
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const platform = plat === "darwin" ? "darwin" : "linux";
  const binDir = join(homedir(), ".local", "bin");
  const oxPath = join(binDir, "ox");
  mkdirSync(binDir, { recursive: true });

  await execAsync(
    `curl -sL "https://github.com/eltmon/ox/releases/download/latest/ox-${platform}-${arch}" -o "${oxPath}" && chmod +x "${oxPath}"`,
    { timeout: 60000 }
  );
  return {
    tool: "ox",
    success: true,
    message: "ox installed to ~/.local/bin/ox",
  };
}

async function installSemgrep(): Promise<InstallResult> {
  // PAN-4585 (FR-1): an explicit install still needs the feature switched on.
  if (!loadConfigSync().config.security.semgrep.enabled) {
    return {
      tool: "semgrep",
      success: false,
      message: "Semgrep support is off (security.semgrep.enabled: false in ~/.overdeck/config.yaml)",
    };
  }
  const outcome = await ensureSemgrepInstalled();
  return {
    tool: "semgrep",
    success: outcome.status === "present" || outcome.status === "installed",
    message: outcome.fix ? `${outcome.message} — ${outcome.fix}` : outcome.message,
  };
}
