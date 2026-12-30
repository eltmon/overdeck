/**
 * PAN-6050 WI-28 (checkpoints CP-14.3, CP-14.5, CP-14.6): the built desktop app, run for real,
 * renders a tab natively and the server's features still work on it.
 *
 * The test launches its own Electron (Playwright `_electron`) on `dist-electron/main.js` with an
 * isolated HOME and OVERDECK_HOME, so its embedded server, internal token and browser profiles
 * are its own; it never attaches to another agent's browser or to the host dashboard. The
 * embedded server listens on 127.0.0.1:7825, which must be free. Calls use the isolated
 * server's internal token, so the caller is an operator (tabs it opens are person-opened).
 *
 * Needs the built server and desktop app, the Electron binary and a display. From the repo root:
 *   npm run build && (cd apps/desktop && npx tsdown && node node_modules/electron/install.js)
 *   cd apps/desktop && VITE_DEV_SERVER_URL= VITEST_INCLUDE_SLOW=1 xvfb-run -a \
 *     npx vitest run --configLoader runner tests/native-compat.slow.test.ts
 *
 * Recorded results (docs/BROWSER-ARCHITECTURE.md, "Desktop native render (P14)"):
 * - CP-14.3 DevTools over the relay: passed (a `/ws/browser-devtools` session evaluates).
 * - CP-14.5 PDF over the relay: failed (`Page.printToPDF` is not found on a guest); fallback
 *   `browser_native_unsupported`.
 * - CP-14.6 agent address blocks: not shown (no agent credential here); fallback: agent-opened
 *   tabs render streamed (`AGENT_TABS_RENDER_NATIVELY = false`), covered by the server tests.
 * - Prompts: HTTP auth goes through P2's host path. Electron cancels JS dialogs in the guest at
 *   once (`confirm` returns false, `alert` returns, `prompt` throws), for people and agents
 *   alike, so the host holds none (a known regression, not native UI). Select menus and file
 *   pickers produce no host output.
 */
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { startNativeCompatSite, type NativeCompatSite } from "./fixtures/native-compat-site";

const BASE = "http://127.0.0.1:7825";
const desktopDir = join(__dirname, "..");

let workDir = "";
let site: NativeCompatSite;
let app: ElectronApplication | undefined;
let window: Page;
let token = "";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { "x-overdeck-internal-token": token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

/** Opens a tab and waits until the desktop's host layer is ready, so it renders natively. */
async function openNative(path: string, on: NativeCompatSite = site): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const opened = await call("POST", "/api/browser/tabs", { owner: { kind: "floating" }, url: on.url(path) });
    if (opened.body?.render === "desktop") {
      await sleep(1_000);
      return opened.body.tabId as string;
    }
    if (typeof opened.body?.tabId === "string") await call("DELETE", `/api/browser/tabs/${opened.body.tabId}`);
    await sleep(1_000);
  }
  throw new Error("No tab rendered natively within 60 s.");
}

const status = async (tabId: string) => (await call("GET", `/api/browser/agent/status?tabId=${tabId}`)).body;

/** Opens a socket with the isolated server's token and the trusted origin. */
const socket = (path: string) => new WebSocket(`ws://127.0.0.1:7825${path}`, { headers: { "x-overdeck-internal-token": token, origin: BASE } });

beforeAll(async () => {
  if (!(await portFree(7825))) throw new Error("Port 7825 is in use; the desktop app's embedded server needs it.");
  site = await startNativeCompatSite();
  workDir = await mkdtemp(join(tmpdir(), "pan-6050-native-compat-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OVERDECK_|PAN_|CLAUDE|VITE_DEV_SERVER_URL)/.test(key)),
  ) as Record<string, string>;
  Object.assign(env, { HOME: workDir, OVERDECK_HOME: join(workDir, ".overdeck"), XDG_CONFIG_HOME: join(workDir, ".config") });
  const electronPath = require("electron") as unknown as string;
  app = await _electron.launch({ executablePath: electronPath, args: [join(desktopDir, "dist-electron/main.js")], env, timeout: 60_000 });
  for (let attempt = 0; attempt < 120 && token === ""; attempt++) {
    const read = (await readFile(join(workDir, ".overdeck/internal-token"), "utf8").catch(() => "")).trim();
    if (read !== "" && (await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false))) token = read;
    else await sleep(1_000);
  }
  if (token === "") throw new Error("The desktop app's embedded server did not start within 120 s.");
  window = await app.firstWindow();
}, 180_000);

afterAll(async () => {
  await app?.close().catch(() => undefined);
  await site?.close();
  if (workDir !== "") await rm(workDir, { recursive: true, force: true });
});

describe("native desktop tabs in the real desktop app (WI-28)", () => {
  it("drives a native tab as an agent, captures it and streams it to a second viewer (ac1)", async () => {
    const tabId = await openNative("/");
    const clicked = await call("POST", "/api/browser/agent/act", { tabId, action: "click", target: { selector: "#go" } });
    expect(clicked.status).toBe(200);
    expect(clicked.body.effects.title).toEqual({ from: "Home", to: "Clicked" });
    const snapshot = await call("POST", "/api/browser/agent/snapshot", { tabId });
    expect(snapshot.body.visibleText).toContain("Clicked");
    const capture = await call("POST", "/api/browser/agent/screenshot", { tabId });
    expect(capture.status).toBe(200);

    const frames = await new Promise<number>((resolve) => {
      const viewer = socket(`/ws/browser?tabId=${tabId}`);
      let bytes = 0;
      viewer.on("message", (data: Buffer, isBinary: boolean) => {
        if (!isBinary) return;
        bytes += data.length;
        viewer.send(JSON.stringify({ type: "ack" }));
        if (bytes > 0) {
          viewer.close();
          resolve(bytes);
        }
      });
      setTimeout(() => {
        viewer.close();
        resolve(bytes);
      }, 10_000);
    });
    expect(frames).toBeGreaterThan(0);
  }, 90_000);

  it("brings the same tab back natively at its last URL after the window reloads (ac2)", async () => {
    const tabId = await openNative("/");
    const started = Date.now();
    await window.reload();
    let back: { render?: string; navStatus?: { url?: string } } | undefined;
    while (Date.now() - started < 12_000) {
      await sleep(500);
      const listed = await call("GET", "/api/browser/tabs?all=1");
      const tabs = (Array.isArray(listed.body) ? listed.body : (listed.body?.tabs ?? [])) as Array<{ tabId: string; render?: string; navStatus?: { url?: string } }>;
      back = tabs.find((tab) => tab.tabId === tabId);
      if (back?.render === "desktop" && Date.now() - started > 2_000) break;
    }
    expect(back?.render).toBe("desktop");
    expect(back?.navStatus?.url).toBe(site.url("/"));
    expect((await call("POST", "/api/browser/agent/act", { tabId, action: "click", target: { selector: "#go" } })).status).toBe(200);
  }, 90_000);

  it("keeps each site's zoom on its own tab, also for two ports of one host", async () => {
    const other = await startNativeCompatSite();
    try {
      const zoomed = await openNative("/");
      const untouched = await openNative("/", other);
      const pixelRatio = async (tabId: string) =>
        (await call("POST", "/api/browser/agent/evaluate", { tabId, expression: "devicePixelRatio" })).body.value as number;
      const viewer = socket(`/ws/browser?tabId=${zoomed}`);
      await new Promise((resolve, reject) => viewer.once("open", resolve).once("error", reject));
      viewer.send(JSON.stringify({ type: "adjust", zoom: "in" }));
      await expect.poll(() => pixelRatio(zoomed), { timeout: 10_000 }).toBeCloseTo(1.1, 2);
      viewer.close();
      expect(await pixelRatio(untouched)).toBe(1);

      expect((await call("POST", "/api/browser/agent/navigate", { tabId: zoomed, action: "reload" })).status).toBe(200);
      expect(await pixelRatio(zoomed)).toBeCloseTo(1.1, 2);
      expect(await pixelRatio(untouched)).toBe(1);
    } finally {
      await other.close();
    }
  }, 90_000);

  it("routes each prompt as recorded: auth through the host, the rest handled by Electron (ac4)", async () => {
    const confirmTab = await openNative("/confirm");
    const asked = await call("POST", "/api/browser/agent/act", { tabId: confirmTab, action: "click", target: { selector: "#ask" } });
    expect(asked.status).toBe(200);
    // Electron answered the confirm itself (false); the host holds no dialog it cannot answer.
    expect(asked.body.effects).toMatchObject({ title: { from: "Confirm", to: "false" }, dialog: null });
    await sleep(500);
    expect((await status(confirmTab)).dialog).toBeNull();

    const authTab = await openNative("/auth");
    await sleep(1_000);
    expect((await status(authTab)).dialog).toMatchObject({ type: "auth" });

    for (const [path, selector] of [["/select", "#pick"], ["/file", "#file"]] as const) {
      const tabId = await openNative(path);
      const acted = await call("POST", "/api/browser/agent/act", { tabId, action: "click", target: { selector }, timeoutMs: 3_000 });
      expect(acted.status).toBe(200);
      expect(await status(tabId)).toMatchObject({ dialog: null, fileChooser: null });
    }
  }, 120_000);

  it("attaches DevTools over the relay (CP-14.3 passed) and refuses PDF (CP-14.5 fallback) (ac5)", async () => {
    const tabId = await openNative("/");
    const answer = await new Promise<string>((resolve) => {
      const devtools = socket(`/ws/browser-devtools?tabId=${tabId}`);
      devtools.on("open", () => devtools.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "6*7", returnByValue: true } })));
      devtools.on("message", (data: Buffer) => {
        if (!String(data).includes('"id":1')) return;
        devtools.close();
        resolve(String(data));
      });
      setTimeout(() => {
        devtools.close();
        resolve("");
      }, 10_000);
    });
    expect(JSON.parse(answer)).toMatchObject({ id: 1, result: { result: { value: 42 } } });

    const pdf = await call("POST", "/api/browser/agent/pdf", { tabId });
    expect(pdf).toMatchObject({ status: 409, body: { error: "browser_native_unsupported" } });
  }, 60_000);
});
