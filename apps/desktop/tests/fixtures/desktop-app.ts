/**
 * Starts the built desktop app for the `*.slow.test.ts` files that need the real one (PAN-6050 WI-28,
 * PAN-8474 WI-6).
 *
 * It launches its own Electron (Playwright `_electron`) on `dist-electron/main.js` with an isolated
 * home, so the embedded server, its internal token and its browser profiles are its own; it never
 * attaches to another agent's browser or to the host dashboard. The embedded server listens on
 * 127.0.0.1:7825, which must be free: a desktop app that runs on this computer has to be closed first.
 * Calls use the isolated server's internal token, so the caller is an operator.
 */
import { createConnection } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { _electron, type ElectronApplication, type Page } from "playwright-core";

const PORT = 7825;
export const BASE = `http://127.0.0.1:${PORT}`;
const desktopDir = join(__dirname, "../..");

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface DesktopApp {
  readonly token: string;
  readonly window: Page;
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;
  /**
   * Opens a tab and waits until the desktop's host layer is ready, so it renders natively. With `agentId`
   * that agent opens it (its state file is in the isolated home), else the operator.
   */
  readonly openNative: (url: string, options?: { readonly profileId?: string; readonly agentId?: string }) => Promise<string>;
  readonly close: () => Promise<void>;
}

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

/** `files` are written below the isolated Overdeck home before the app starts. */
export async function startDesktopApp(options: { readonly files?: Readonly<Record<string, string>> } = {}): Promise<DesktopApp> {
  if (!(await portFree(PORT))) throw new Error(`Port ${PORT} is in use; the desktop app's embedded server needs it. Close the Overdeck desktop app that runs on this computer.`);
  const workDir = await mkdtemp(join(tmpdir(), "overdeck-desktop-test-"));
  const overdeckHome = join(workDir, ".overdeck");
  for (const [path, content] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(overdeckHome, path)), { recursive: true });
    await writeFile(join(overdeckHome, path), content);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OVERDECK_|PAN_|CLAUDE|VITE_DEV_SERVER_URL)/.test(key)),
  ) as Record<string, string>;
  Object.assign(env, { HOME: workDir, OVERDECK_HOME: overdeckHome, XDG_CONFIG_HOME: join(workDir, ".config") });
  if (process.platform === "win32") {
    const [roaming, local] = [join(workDir, "AppData/Roaming"), join(workDir, "AppData/Local")];
    await mkdir(roaming, { recursive: true });
    await mkdir(local, { recursive: true });
    Object.assign(env, { USERPROFILE: workDir, APPDATA: roaming, LOCALAPPDATA: local });
  }

  let app: ElectronApplication | undefined;
  const close = async () => {
    await app?.close().catch(() => undefined);
    // Windows can hold a file of the app for a moment after it ended.
    await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch((error: unknown) => console.warn(`Left ${workDir} behind:`, error));
  };
  try {
    app = await _electron.launch({
      executablePath: require("electron") as unknown as string,
      args: [join(desktopDir, "dist-electron/main.js")],
      env,
      // Playwright would add --no-sandbox on Linux; people run the app with the sandbox.
      chromiumSandbox: true,
      timeout: 60_000,
    });
    let token = "";
    for (let attempt = 0; attempt < 120 && token === ""; attempt++) {
      const read = (await readFile(join(overdeckHome, "internal-token"), "utf8").catch(() => "")).trim();
      if (read !== "" && (await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false))) token = read;
      else await sleep(1_000);
    }
    if (token === "") throw new Error("The desktop app's embedded server did not start within 120 s.");
    const window = await app.firstWindow();

    const call: DesktopApp["call"] = async (method, path, body, headers = {}) => {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { "x-overdeck-internal-token": token, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      try {
        return { status: response.status, body: JSON.parse(text) };
      } catch {
        return { status: response.status, body: text };
      }
    };
    const openNative: DesktopApp["openNative"] = async (url, { profileId, agentId } = {}) => {
      let last: unknown;
      for (let attempt = 0; attempt < 60; attempt++) {
        let opened = agentId === undefined
          ? await call("POST", "/api/browser/tabs", { owner: { kind: "floating" }, url, ...(profileId === undefined ? {} : { profileId }) })
          : await call("POST", "/api/browser/agent/open", { url, reuse: false }, { "x-overdeck-browser-agent": agentId });
        if (agentId !== undefined && opened.status === 201) opened = await call("GET", `/api/browser/tabs/${opened.body.tabId}`);
        if (opened.body?.render === "desktop") {
          await sleep(1_000);
          return opened.body.tabId as string;
        }
        last = opened.body;
        if (typeof opened.body?.tabId === "string") await call("DELETE", `/api/browser/tabs/${opened.body.tabId}`);
        await sleep(1_000);
      }
      throw new Error(`No tab rendered natively within 60 s. The last answer: ${JSON.stringify(last)}`);
    };
    return { token, window, call, openNative, close };
  } catch (error) {
    await close();
    throw error;
  }
}
