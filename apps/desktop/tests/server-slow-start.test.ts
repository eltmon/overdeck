/**
 * PAN-8277: a slow embedded server gets one notice, the window after 90 s at the latest,
 * and further asking while its process lives. spawn and fetch are mocked; no server starts.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "pan-8277-server-"));
const entry = join(dir, "server.js");
writeFileSync(entry, "");

const children = vi.hoisted(() => [] as EventEmitter[]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        pid: 4242,
      });
      children.push(child);
      return child;
    }),
  };
});
vi.mock("../src/main.js", () => ({
  resolveServerEntry: () => entry,
  resolveServerStaticDir: () => null,
}));

const { startServer, stopServer } = await import("../src/server.js");

/** Starts the server child; its health endpoint answers from `answersAt` ms on. */
function start(answersAt: number) {
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (Date.now() < answersAt) throw new Error("connect ECONNREFUSED");
    return { ok: true };
  }));
  const readyAt: number[] = [];
  const noticeAt: number[] = [];
  startServer(() => readyAt.push(Date.now()), () => noticeAt.push(Date.now()));
  const child = children.at(-1)!;
  child.emit("spawn");
  return { child, readyAt, noticeAt };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  stopServer();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a slow embedded server (PAN-8277)", () => {
  it("a server that answers after 20 s", async () => {
    const { readyAt, noticeAt } = start(20_000);

    await vi.advanceTimersByTimeAsync(120_000);

    expect(noticeAt).toEqual([10_000]);
    expect(readyAt).toEqual([20_000]);
  });

  it("a server that answers after 100 s", async () => {
    const { readyAt, noticeAt } = start(100_000);

    await vi.advanceTimersByTimeAsync(120_000);

    expect(noticeAt).toEqual([10_000]);
    expect(readyAt).toEqual([90_000, 100_000]);
  });

  it("a server that ends", async () => {
    const { child, readyAt } = start(20_000);
    await vi.advanceTimersByTimeAsync(5_000);

    child.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(readyAt).toEqual([]);
  });
});
