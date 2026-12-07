/**
 * PAN-5756: the embedded server is told the exact origin the window loads
 * (http://127.0.0.1:<port>), so its own links never use a localhost alias, which can
 * resolve to an IPv6 socket another local process owns. spawn is mocked; no server starts.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "pan-5756-server-"));
const entry = join(dir, "server.js");
writeFileSync(entry, "");

const spawned = vi.hoisted(() => [] as Array<{ env: Record<string, string | undefined>; stdio: unknown[] }>);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((_cmd: string, _args: string[], options: { env: Record<string, string | undefined>; stdio: unknown[] }) => {
      spawned.push({ env: options.env, stdio: options.stdio });
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        pid: 4242,
      });
      return child;
    }),
  };
});
vi.mock("../src/main.js", () => ({
  resolveServerEntry: () => entry,
  resolveServerStaticDir: () => null,
}));

const { startServer, stopServer } = await import("../src/server.js");

afterAll(() => {
  stopServer();
  rmSync(dir, { recursive: true, force: true });
});

describe("embedded server env (PAN-5756)", () => {
  it("passes DASHBOARD_URL as the exact 127.0.0.1 origin of its port", () => {
    startServer(() => undefined);
    expect(spawned).toHaveLength(1);
    const env = spawned[0]!.env;
    expect(env["DASHBOARD_URL"]).toBe(`http://127.0.0.1:${env["API_PORT"]}`);
    expect(env["DASHBOARD_URL"]).not.toContain("localhost");
  });

  it("sets OVERDECK_MODE=desktop and never sets HOST (PAN-5758)", () => {
    const originalHost = process.env["HOST"];
    delete process.env["HOST"];
    try {
      stopServer();
      startServer(() => undefined);
      const env = spawned.at(-1)!.env;
      expect(env["OVERDECK_MODE"]).toBe("desktop");
      expect("HOST" in env).toBe(false);
    } finally {
      if (originalHost !== undefined) process.env["HOST"] = originalHost;
    }
  });
});

describe("desktop browser channel (PAN-6050 D-3)", () => {
  it("spawns the server with five stdio entries and the channel fds 3 and 4", () => {
    stopServer();
    startServer(() => undefined);
    const { env, stdio } = spawned.at(-1)!;
    expect(stdio).toEqual(["ignore", "pipe", "pipe", "pipe", "pipe"]);
    expect(env["OVERDECK_DESKTOP_BROWSER_EVENTS_FD"]).toBe("3");
    expect(env["OVERDECK_DESKTOP_BROWSER_COMMANDS_FD"]).toBe("4");
  });
});
