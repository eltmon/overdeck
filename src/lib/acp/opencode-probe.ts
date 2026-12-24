/**
 * Which OpenCode this is, and how `opencode acp` must be started (PAN-7028).
 *
 * - 1.x takes `--hostname` and `--port` and serves its control API on that port,
 *   open to any local caller unless Overdeck sets a password (PAN-6256).
 * - 2.x takes neither flag. It talks ACP over stdio only, and keeps its server on a
 *   private port with a private password that Overdeck never reads.
 *
 * The version and the flags `opencode acp --help` lists must agree. Anything else is
 * refused with an error that names the version: a 1.x started without the flags and
 * the password would be an open server, so there is no default to fall back to.
 *
 * The ACP host is a new process per launch, so the answer is cached on disk, per
 * binary, in `<OVERDECK_HOME>/cache/opencode-cli.json`. The key is the real path with
 * its size and change time; the modification time is useless, because npm and the
 * OpenCode installer ship every version with the same one. A version-manager shim does
 * not change when the version behind it does, so a failed launch forgets the entry.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { extractSemver } from "../herdr-setup/binary.js";
import { getOverdeckHome } from "../paths.js";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 10_000;

export type OpenCodeAcpMode = "control-server" | "stdio";

export interface OpenCodeCli {
  readonly version: string;
  readonly mode: OpenCodeAcpMode;
}

export interface OpenCodeProbeDeps {
  readonly overdeckHome?: string;
  /** Runs the binary and returns everything it printed; rejects when it fails. */
  readonly run?: (binaryPath: string, args: readonly string[]) => Promise<string>;
}

interface CacheEntry extends OpenCodeCli {
  readonly identity: string;
}

async function runCli(binaryPath: string, args: readonly string[]): Promise<string> {
  const { stdout, stderr } = await execFileAsync(binaryPath, [...args], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
  return `${stdout}\n${stderr}`;
}

export function openCodeMajor(version: string): string {
  return version.split(".")[0]!;
}

function classify(binaryPath: string, versionOutput: string, acpHelp: string): OpenCodeCli {
  const version = extractSemver(versionOutput);
  const major = version ? openCodeMajor(version) : undefined;
  if (!version || (major !== "1" && major !== "2")) {
    const name = version ?? (versionOutput.trim().split("\n")[0]!.slice(0, 80) || "(no version printed)");
    throw new Error(
      `Overdeck does not support OpenCode ${name} (${binaryPath}). It supports OpenCode 1.x and 2.x. ` +
        "Install one of those, then start the conversation again.",
    );
  }
  const takesPort = /(^|\s)--hostname\b/m.test(acpHelp) && /(^|\s)--port\b/m.test(acpHelp);
  if (takesPort !== (major === "1")) {
    throw new Error(
      `Overdeck cannot start OpenCode ${version} (${binaryPath}): its "opencode acp" command ` +
        `${takesPort ? "takes" : "does not take"} --hostname and --port, unlike the ${major}.x versions Overdeck knows. ` +
        "Install another 1.x or 2.x version, then start the conversation again.",
    );
  }
  return { version, mode: takesPort ? "control-server" : "stdio" };
}

function cachePath(overdeckHome: string): string {
  return join(overdeckHome, "cache", "opencode-cli.json");
}

async function readCache(overdeckHome: string): Promise<Record<string, CacheEntry>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cachePath(overdeckHome), "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, CacheEntry>) : {};
  } catch {
    return {}; // Missing or unreadable: the probe runs again and rewrites it.
  }
}

async function writeCache(overdeckHome: string, entries: Record<string, CacheEntry>): Promise<void> {
  const path = cachePath(overdeckHome);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true }).catch(() => undefined); // The next launch probes again.
  }
}

async function identify(binaryPath: string): Promise<{ path: string; identity: string } | null> {
  try {
    const path = await realpath(binaryPath);
    const { size, ctimeMs } = await stat(path);
    return { path, identity: `${size}:${ctimeMs}` };
  } catch {
    return null;
  }
}

/** The version and ACP mode of an OpenCode binary. Throws when Overdeck cannot start that version. */
export async function probeOpenCodeCli(binaryPath: string, deps: OpenCodeProbeDeps = {}): Promise<OpenCodeCli> {
  const overdeckHome = deps.overdeckHome ?? getOverdeckHome();
  const run = deps.run ?? runCli;
  const file = await identify(binaryPath);
  if (file) {
    const cached = (await readCache(overdeckHome))[file.path];
    if (cached?.identity === file.identity && (cached.mode === "control-server" || cached.mode === "stdio")) {
      return { version: cached.version, mode: cached.mode };
    }
  }
  let output: [string, string];
  try {
    output = await Promise.all([run(binaryPath, ["--version"]), run(binaryPath, ["acp", "--help"])]);
  } catch (error) {
    throw new Error(
      `Could not read the version of OpenCode at ${binaryPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const cli = classify(binaryPath, ...output);
  if (file) await writeCache(overdeckHome, { ...(await readCache(overdeckHome)), [file.path]: { ...cli, identity: file.identity } });
  return cli;
}

/** Drops a binary's cached answer, so the next launch probes it again. */
export async function forgetOpenCodeCli(binaryPath: string, overdeckHome: string = getOverdeckHome()): Promise<void> {
  const file = await identify(binaryPath);
  if (!file) return;
  const { [file.path]: dropped, ...rest } = await readCache(overdeckHome);
  if (dropped) await writeCache(overdeckHome, rest);
}
