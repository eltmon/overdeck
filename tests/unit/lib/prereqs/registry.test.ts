import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Simulate real tmux CLI behavior: `tmux -V` succeeds, `tmux --version` exits 1
// with a usage error. The regression (pan up saying "tmux not found. Installing..."
// on machines that have tmux) came from probing with the default --version flag.
const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      cmd: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      if (cmd === "tmux" && args[0] === "-V") {
        cb(null, "tmux 3.4", "");
      } else if (cmd === "tmux") {
        cb(new Error("usage: tmux [-2CDlNuVv] ..."));
      } else {
        cb(null, "", "");
      }
    },
  ),
);

vi.mock("node:child_process", () => ({
  exec: vi.fn(),
  execFile: execFileMock,
}));

const loadConfigSyncMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/config-yaml.js", () => ({
  loadConfigSync: loadConfigSyncMock,
}));

const ensureSemgrepInstalledMock = vi.hoisted(() => vi.fn());
const readSemgrepVersionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/semgrep/install.js", () => ({
  ensureSemgrepInstalled: ensureSemgrepInstalledMock,
  readSemgrepVersion: readSemgrepVersionMock,
  managedSemgrepPath: () => "/home/test/.overdeck/bin/semgrep",
  SEMGREP_VERSION: "1.180.0",
}));

const ensureManagedToolMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/managed-tools/install.js", () => ({
  ensureManagedTool: ensureManagedToolMock,
  managedToolUsable: (result: { status: string }) => result.status === "installed",
}));

import {
  detectLinuxPackageManager,
  ensureHostTools,
  getLinuxInstallCommand,
  isToolInstalled,
  installTool,
  INSTALLABLE_TOOLS,
  PREREQ_REGISTRY,
} from "../../../../src/lib/prereqs/registry.js";

function mockSemgrepEnabled(enabled: boolean): void {
  loadConfigSyncMock.mockReturnValue({ config: { security: { semgrep: { enabled } } } });
}

describe("isToolInstalled", () => {
  it("detects tmux via -V (tmux does not support --version)", async () => {
    await expect(isToolInstalled("tmux")).resolves.toBe(true);
    const tmuxCalls = execFileMock.mock.calls.filter(([cmd]) => cmd === "tmux");
    expect(tmuxCalls).toHaveLength(1);
    expect(tmuxCalls[0][1]).toEqual(["-V"]);
  });
});

describe("detectLinuxPackageManager", () => {
  it.each(["pacman", "dnf", "zypper", "apk", "apt-get"] as const)(
    "detects %s when it is available",
    async (availablePackageManager) => {
      const commandAvailable = vi.fn(
        async (command: string) => command === availablePackageManager,
      );

      await expect(detectLinuxPackageManager(commandAvailable)).resolves.toBe(
        availablePackageManager,
      );
    },
  );

  it("returns null when no supported package manager is available", async () => {
    await expect(detectLinuxPackageManager(async () => false)).resolves.toBeNull();
  });
});

describe("Linux package install commands", () => {
  it.each([
    ["pacman", "sudo pacman -S --noconfirm bubblewrap"],
    ["dnf", "sudo dnf install -y bubblewrap"],
    ["zypper", "sudo zypper install -y bubblewrap"],
    ["apk", "sudo apk add bubblewrap"],
    ["apt-get", "sudo apt-get update && sudo apt-get install -y bubblewrap"],
  ] as const)("builds the bubblewrap command for %s", (packageManager, expected) => {
    expect(getLinuxInstallCommand("bubblewrap", packageManager)).toBe(expected);
  });
});

describe("semgrep prerequisite (PAN-4585)", () => {
  it("registers semgrep as an installable tool with its own feature key", () => {
    expect(INSTALLABLE_TOOLS).toContain("semgrep");
    expect(PREREQ_REGISTRY.useSemgrep).toEqual(["semgrep"]);
  });

  it("refuses to install while the feature is disabled, without calling the installer", async () => {
    mockSemgrepEnabled(false);
    const result = await installTool("semgrep");
    expect(result.success).toBe(false);
    expect(result.message).toContain("security.semgrep.enabled");
    expect(ensureSemgrepInstalledMock).not.toHaveBeenCalled();
  });

  it("succeeds when enabled and the installer reports installed", async () => {
    mockSemgrepEnabled(true);
    ensureSemgrepInstalledMock.mockResolvedValue({
      status: "installed",
      version: "1.180.0",
      message: "Installed Semgrep 1.180.0",
    });
    const result = await installTool("semgrep");
    expect(result.success).toBe(true);
  });

  it("reports installed only when enabled and the managed version matches the pin", async () => {
    mockSemgrepEnabled(true);
    readSemgrepVersionMock.mockResolvedValue("1.180.0");
    await expect(isToolInstalled("semgrep")).resolves.toBe(true);

    readSemgrepVersionMock.mockResolvedValue("1.179.0");
    await expect(isToolInstalled("semgrep")).resolves.toBe(false);
  });

  it("reports not installed while disabled, without probing the version", async () => {
    mockSemgrepEnabled(false);
    readSemgrepVersionMock.mockClear();
    await expect(isToolInstalled("semgrep")).resolves.toBe(false);
    expect(readSemgrepVersionMock).not.toHaveBeenCalled();
  });
});

describe("ensureHostTools (PAN-5169)", () => {
  const originalExecFileImpl = execFileMock.getMockImplementation();

  beforeEach(() => {
    execFileMock.mockImplementation(
      (
        cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        if (cmd === "tmux") {
          cb(Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }));
        } else {
          cb(null, "", "");
        }
      },
    );
  });

  afterEach(() => {
    execFileMock.mockImplementation(originalExecFileImpl!);
    vi.restoreAllMocks();
  });

  it("neither installs tmux nor exits under the herdr backend", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await ensureHostTools({ backend: "herdr" });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(ensureManagedToolMock).not.toHaveBeenCalled();
  });

  it("does nothing on Windows, whatever the backend (PAN-8131)", async () => {
    execFileMock.mockClear();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await ensureHostTools({ backend: "tmux", platform: "win32" });
    await ensureHostTools({ backend: "herdr", platform: "win32" });
    expect(execFileMock).not.toHaveBeenCalled();
    expect(ensureManagedToolMock).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("exits 1 under the tmux backend when tmux is missing and the installer fails", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    ensureManagedToolMock.mockResolvedValue({ status: "failed", message: "HTTP 503" });
    await ensureHostTools({ backend: "tmux" });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("HTTP 503");
  });
});
