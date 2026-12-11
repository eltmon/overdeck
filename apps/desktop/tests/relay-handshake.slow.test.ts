/**
 * PAN-6050 WI-7, checkpoint CP-14.1: Playwright's `chromium.connectOverCDP` drives a real
 * Electron `<webview>` guest through the ported relay (WI-2).
 *
 * Needs the Electron binary and a display. From apps/desktop:
 *   node node_modules/electron/install.js
 *   VITEST_INCLUDE_SLOW=1 xvfb-run -a npx vitest run --configLoader runner tests/relay-handshake.slow.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { chromium, type Browser } from "playwright-core";
import { build } from "tsdown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const FIXTURE_HTML = `<!doctype html><title>Relay probe</title><body style="background:#3a6"><h1 id="hello">Relay probe</h1></body>`;

let server: Server;
let pageUrl = "";
let workDir = "";
let electron: ChildProcess | undefined;
let browser: Browser | undefined;
const electronLog: string[] = [];

async function startFixtureServer(): Promise<void> {
  server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(request.url === "/second" ? FIXTURE_HTML.replace("Relay probe</h1>", "Second page</h1>") : FIXTURE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  pageUrl = `http://127.0.0.1:${port}/`;
}

async function buildProbe(): Promise<string> {
  const outDir = join(workDir, "probe");
  await build({
    entry: [join(__dirname, "fixtures/relay-probe-main.ts")],
    outDir,
    format: "cjs",
    outExtensions: () => ({ js: ".js" }),
    deps: { neverBundle: ["electron"] },
    logLevel: "warn",
    config: false,
  });
  return join(outDir, "relay-probe-main.js");
}

async function launchProbe(main: string): Promise<string> {
  // In Node, the electron package's main export is the binary's path.
  const binary = require("electron") as unknown as string;
  electron = spawn(binary, [main], {
    env: { ...process.env, RELAY_PROBE_URL: pageUrl, RELAY_PROBE_USER_DATA: join(workDir, "user-data") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  electron.stderr?.on("data", (chunk: Buffer) => electronLog.push(chunk.toString()));
  const lines = createInterface({ input: electron.stdout! });
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no relay endpoint in 30 s:\n${electronLog.join("")}`)), 30_000);
    electron!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`electron exited ${code}:\n${electronLog.join("")}`));
    });
    lines.on("line", (line) => {
      const match = /^RELAY_ENDPOINT (ws:\/\/\S+)$/.exec(line);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
  });
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "overdeck-relay-probe-"));
  await startFixtureServer();
  const endpoint = await launchProbe(await buildProbe());
  browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
}, 120_000);

afterAll(async () => {
  electron?.kill("SIGKILL");
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe("CP-14.1 relay handshake (real Electron)", () => {
  const page = () => {
    const context = browser!.contexts()[0];
    const first = context?.pages()[0];
    if (!context || !first) throw new Error(`no page over the relay; electron log:\n${electronLog.join("")}`);
    return { context, page: first };
  };

  it("loads the fixture with goto and evaluates in the guest", async () => {
    const { page: guest } = page();
    await guest.goto(`${pageUrl}second`);
    expect(await guest.textContent("h1")).toBe("Second page");
    expect(await guest.evaluate("1+1")).toBe(2);
  });

  it("takes a PNG screenshot", async () => {
    const png = await page().page.screenshot();
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  it("gives a second CDP session screencast frames", async () => {
    const { context, page: guest } = page();
    const session = await context.newCDPSession(guest);
    const frame = new Promise<string>((resolve) => {
      session.on("Page.screencastFrame", (event) => {
        void session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
        resolve(event.data);
      });
    });
    await session.send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 });
    // Paint something new, so Chromium has a frame to send.
    await guest.evaluate(() => {
      document.body.style.background = "#a36";
    });
    const data = await frame;
    expect(data.length).toBeGreaterThan(0);
    await session.send("Page.stopScreencast").catch(() => {});
    await session.detach().catch(() => {});
  });

  it("adds and reads cookies through the context (D-7)", async () => {
    const { context } = page();
    await context.addCookies([{ name: "probe", value: "relay", url: pageUrl }]);
    const cookies = await context.cookies(pageUrl);
    expect(cookies).toContainEqual(expect.objectContaining({ name: "probe", value: "relay" }));
  });
});
