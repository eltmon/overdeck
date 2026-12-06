// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserContexts.test.ts @ c60c07ab2a1
//
// PAN-6037: tests that launch Playwright's real Chromium. Run with VITEST_INCLUDE_SLOW=1
// after `pan browser setup` (or `npx playwright install chromium`).
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { chromium } from "playwright-core";
import { describe, expect, it } from "vitest";

import {
  INCOGNITO_BROWSER_PROFILE_ID,
  presentIdentity,
  ServerBrowserContexts,
  stubWorkerBadges,
} from "../server-browser-contexts.js";

const options = (profilesDir: string) => ({
  profilesDir,
  executable: async () => chromium.executablePath(),
  env: process.env,
  // Sandboxing needs a host setup that CI and containers may lack; these tests check Playwright.
  sandbox: false,
  chrome: { version: "", platform: process.platform },
});

describe("ServerBrowserContexts against real Chromium (PAN-6037)", () => {
  it("finds Playwright's in-process session for stubWorkerBadges on this playwright-core", async () => {
    const browser = await chromium.launch({ headless: true, channel: "chromium", chromiumSandbox: false });
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "overdeck-browser-badges-"));
    try {
      expect(stubWorkerBadges(browser)).toBe(true);
      const context = await chromium.launchPersistentContext(NodePath.join(directory, "profile"), {
        headless: true,
        channel: "chromium",
        chromiumSandbox: false,
      });
      try {
        expect(stubWorkerBadges(context)).toBe(true);
        const page = await context.newPage();
        expect(await page.evaluate("1 + 1")).toBe(2);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("sends one Chrome identity from a page and from its service worker", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "overdeck-browser-identity-"));
    const server = NodeHttp.createServer((request, response) => {
      const send = (type: string, body: string) => response.writeHead(200, { "content-type": type }).end(body);
      if (request.url === "/worker.js") {
        return send(
          "text/javascript",
          `addEventListener("activate", (event) => event.waitUntil(clients.claim()));
           addEventListener("fetch", (event) => event.respondWith(fetch(event.request)));`,
        );
      }
      if (request.url === "/identity") {
        return send(
          "application/json",
          JSON.stringify({ userAgent: request.headers["user-agent"], brands: request.headers["sec-ch-ua"] }),
        );
      }
      return send("text/html", "<!doctype html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      // What this browser sends on this host without any override, as the oracle.
      const probe = await chromium.launch({ headless: true, channel: "chromium", chromiumSandbox: false });
      const version = probe.version();
      const major = version.split(".")[0];
      const headless = await (await probe.newPage()).evaluate(() => navigator.userAgent);
      await probe.close();
      const pool = new ServerBrowserContexts({
        ...options(directory),
        chrome: { version, platform: process.platform },
      });
      try {
        const context = await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
        const page = await context.newPage();
        await presentIdentity(await context.newCDPSession(page), { platform: process.platform, arch: process.arch }, "chrome");
        await page.goto(`http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`);
        const [fromPage, throughWorker] = (await page.evaluate(`(async () => {
          const identity = async () => (await fetch("/identity")).json();
          const fromPage = await identity();
          const controlled = new Promise((resolve) =>
            navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }),
          );
          await navigator.serviceWorker.register("/worker.js");
          await controlled;
          return [fromPage, await identity()];
        })()`)) as ReadonlyArray<{ readonly userAgent: string; readonly brands: string }>;
        // New headless Chromium (channel "chromium") sends a reduced HeadlessChrome/<major>.0.0.0
        // token; t3code's chrome-headless-shell sent the full version.
        expect(headless).toMatch(/HeadlessChrome\/[\d.]+ /);
        expect(fromPage?.userAgent).toBe(headless.replace(/HeadlessChrome\/[\d.]+/, `Chrome/${major}.0.0.0`));
        expect(fromPage?.brands).toContain('"Google Chrome"');
        expect(throughWorker?.userAgent).toBe(fromPage?.userAgent);
      } finally {
        await pool.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
