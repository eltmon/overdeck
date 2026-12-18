/**
 * PAN-5169: darwin installers refuse to run `brew install` automatically when
 * `brew` is not on PATH, naming a download URL instead. Lives in its own
 * file because a module-level `platform.js` mock would otherwise flip the
 * platform for every test in registry.test.ts.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/lib/platform.js", () => ({
  detectPlatform: () => Effect.succeed("darwin"),
}));

const execMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  exec: execMock,
  execFile: vi.fn(),
}));

const loadConfigSyncMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/config-yaml.js", () => ({
  loadConfigSync: loadConfigSyncMock,
}));

vi.mock("../../../../src/lib/semgrep/install.js", () => ({
  ensureSemgrepInstalled: vi.fn(),
  readSemgrepVersion: vi.fn(),
  managedSemgrepPath: () => "/home/test/.overdeck/bin/semgrep",
  SEMGREP_VERSION: "1.180.0",
}));

// PAN-6656: jq's installer and probe are shared with pan install/doctor; fake them here so
// this suite never downloads a real jq. jqAvailable and jqUsable stay real.
const ensureJqInstalledMock = vi.hoisted(() => vi.fn());
const probeJqMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/prereqs/jq.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/lib/prereqs/jq.js")>();
  return { ...actual, ensureJqInstalled: ensureJqInstalledMock, probeJq: probeJqMock };
});

import { ensureHostTools, installTool } from "../../../../src/lib/prereqs/registry.js";

let originalPath: string | undefined;
let dir: string;

describe("darwin installs without Homebrew (PAN-5169)", () => {
  beforeEach(() => {
    originalPath = process.env.PATH;
    dir = mkdtempSync(join(tmpdir(), "pan-5169-brew-guard-"));
    process.env.PATH = dir;
    execMock.mockReset();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("refuses to install tmux without brew on PATH, naming the download URL", async () => {
    const result = await installTool("tmux");
    expect(result).toMatchObject({ tool: "tmux", success: false });
    expect(result.message).toContain("Homebrew (brew) is not on PATH");
    expect(execMock).not.toHaveBeenCalled();
  });

  it("installs jq via the shared installer (PAN-6656)", async () => {
    ensureJqInstalledMock.mockResolvedValue({ status: "installed", message: "Installed jq 1.8.1 to ~/.overdeck/cli-bin/jq (checksum verified); agent launches put this directory on PATH" });
    const result = await installTool("jq");
    expect(result).toMatchObject({ tool: "jq", success: true });
    expect(execMock).not.toHaveBeenCalled();
  });

  it("reports a failed jq install with its fix (PAN-6656)", async () => {
    ensureJqInstalledMock.mockResolvedValue({
      status: "failed",
      message: "Could not download jq 1.8.1 from https://…: HTTP 503",
      fix: "Check network access to github.com, then run pan install again",
    });
    const result = await installTool("jq");
    expect(result).toMatchObject({ tool: "jq", success: false });
    expect(result.message).toContain("Check network access to github.com, then run pan install again");
    expect(execMock).not.toHaveBeenCalled();
  });

  it("ensureHostTools reports the jq fix and never an 'Install manually' line (PAN-6656)", async () => {
    probeJqMock.mockResolvedValue({ state: "missing" });
    ensureJqInstalledMock.mockResolvedValue({
      status: "failed",
      message: "Could not download jq 1.8.1 from https://…: HTTP 503",
      fix: "Check network access to github.com, then run pan install again",
    });
    const { execFile } = await import("node:child_process");
    vi.mocked(execFile).mockImplementation(
      ((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        cb(Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }));
      }) as never,
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await ensureHostTools({ backend: "herdr" });

    const messages = errorSpy.mock.calls.map(([msg]) => String(msg));
    expect(messages.some((msg) => msg.includes("Check network access to github.com, then run pan install again"))).toBe(true);
    expect(messages.some((msg) => msg.includes("Install manually"))).toBe(false);
  });

  it("installs tmux via brew when brew is on PATH", async () => {
    const brewPath = join(dir, "brew");
    writeFileSync(brewPath, "#!/bin/sh\n");
    chmodSync(brewPath, 0o755);
    execMock.mockImplementation(
      ((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
        cb(null, "", "");
      }) as never,
    );
    const result = await installTool("tmux");
    expect(result).toMatchObject({ tool: "tmux", success: true });
    expect(execMock).toHaveBeenCalledWith("brew install tmux", expect.anything(), expect.anything());
  });

  it("ensureHostTools's warning names the download URL, not a bare brew install hint, with no brew on PATH", async () => {
    const { execFile } = await import("node:child_process");
    vi.mocked(execFile).mockImplementation(
      ((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        cb(Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }));
      }) as never,
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await ensureHostTools({ backend: "herdr" });
    const messages = logSpy.mock.calls.map(([msg]) => String(msg));
    expect(messages.some((msg) => msg.includes("https://github.com/tmux/tmux/wiki/Installing"))).toBe(true);
    expect(messages.some((msg) => msg.includes("Install manually: brew install tmux"))).toBe(false);
  });
});
