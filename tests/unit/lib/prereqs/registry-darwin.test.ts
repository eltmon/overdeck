/**
 * PAN-8103: the registry installs its tools from the pinned table. Not one of them needs sudo, Homebrew or curl, on
 * macOS or on Linux, and neither does the host-tool step of `pan up`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", () => {
  const record = (command: string, args: unknown, ...rest: unknown[]) => {
    spawned.push([command, ...(Array.isArray(args) ? args : [])].join(" "));
    const done = [args, ...rest].find((value) => typeof value === "function") as ((error: Error | null, stdout?: string) => void) | undefined;
    done?.(command.endsWith("mkcert") ? null : Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }), "");
  };
  return { exec: record, execFile: record, spawn: record };
});

vi.mock("../../../../src/lib/config-yaml.js", () => ({ loadConfigSync: vi.fn() }));
vi.mock("../../../../src/lib/semgrep/install.js", () => ({
  ensureSemgrepInstalled: vi.fn(),
  readSemgrepVersion: vi.fn(),
  managedSemgrepPath: () => "/home/test/.overdeck/bin/semgrep",
  SEMGREP_VERSION: "1.180.0",
}));

const ensureManagedToolMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/managed-tools/install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/lib/managed-tools/install.js")>()),
  ensureManagedTool: ensureManagedToolMock,
}));
const ensureJqInstalledMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/prereqs/jq.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/lib/prereqs/jq.js")>()),
  ensureJqInstalled: ensureJqInstalledMock,
  probeJq: async () => ({ state: "missing" }),
}));

import { ensureHostTools, installTool, INSTALLABLE_TOOLS } from "../../../../src/lib/prereqs/registry.js";

const PINNED = ["tmux", "gh", "glab", "mkcert", "ttyd", "jq"] as const;

beforeEach(() => {
  spawned.length = 0;
  ensureManagedToolMock.mockReset().mockImplementation(async (tool: string) => ({
    status: "installed", path: `/home/test/.overdeck/tools/bin/${tool}`, message: `${tool} is installed.`,
  }));
  ensureJqInstalledMock.mockReset().mockResolvedValue({ status: "installed", message: "Installed jq 1.8.1" });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("installs from the pinned table (PAN-8103)", () => {
  it.each(PINNED)("installs %s without sudo, brew or curl", async (tool) => {
    expect(INSTALLABLE_TOOLS).toContain(tool);
    expect(await installTool(tool)).toMatchObject({ tool, success: true });
    expect(spawned).toEqual(tool === "mkcert" ? ["/home/test/.overdeck/tools/bin/mkcert -install"] : []);
  });

  it("reports why a tool could not be installed", async () => {
    ensureManagedToolMock.mockResolvedValue({ status: "failed", message: "Overdeck could not get tmux 3.8a: HTTP 503", error: new Error("HTTP 503") });
    expect(await installTool("tmux")).toEqual({ tool: "tmux", success: false, message: "Overdeck could not get tmux 3.8a: HTTP 503" });
    ensureManagedToolMock.mockResolvedValue({ status: "unsupported", message: "Overdeck has no ttyd build for darwin-arm64." });
    expect(await installTool("ttyd")).toMatchObject({ success: false, message: "Overdeck has no ttyd build for darwin-arm64." });
  });

  it.each(["tmux", "herdr"] as const)("runs the host-tool step of pan up without sudo under %s", async (backend) => {
    await ensureHostTools({ backend });
    expect(ensureManagedToolMock.mock.calls.map(([tool]) => tool)).toEqual(backend === "tmux" ? ["tmux"] : []);
    expect(ensureJqInstalledMock).toHaveBeenCalledTimes(1);
    expect(spawned.filter((command) => /sudo|brew|curl/.test(command))).toEqual([]);
  });
});
