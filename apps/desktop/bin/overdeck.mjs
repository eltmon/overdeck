#!/usr/bin/env node
/**
 * overdeck desktop launcher — invoked via `npx @overdeck/desktop` (or the
 * `overdeck-desktop` bin after a global install of @overdeck/desktop). The plain
 * `overdeck` command belongs to the @overdeck/core engine, not this GUI shell.
 *
 * Responsibilities:
 *   1. Verify Node 22+ is running.
 *   2. Verify the dashboard server bundle exists inside the package.
 *   3. Locate the electron binary installed alongside this package.
 *   4. Spawn Electron with dist-electron/main.js as the entry point.
 *
 * Missing tools (tmux, ttyd, etc.) are handled lazily by the app — no upfront
 * install step is required to open Command Deck.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageDir = join(__dirname, "..");

// ─── Prerequisite checks ──────────────────────────────────────────────────────

/** Check Node.js major version is >= 22. */
function checkNodeVersion() {
  const [major] = process.versions.node.split(".").map(Number);
  if (major < 22) {
    console.error(
      `[overdeck] Node.js 22 or later is required (found ${process.versions.node}).`
    );
    console.error("  Update Node.js: https://nodejs.org");
    process.exit(1);
  }
}

/** Verify the dashboard server bundle exists inside the package. */
function checkServerBundle() {
  const serverPath = join(packageDir, "server", "server.js");
  if (!existsSync(serverPath)) {
    console.error("[overdeck] Dashboard server bundle not found.");
    console.error(`  Expected: ${serverPath}`);
    console.error("  This package may not have been built correctly.");
    console.error("  Try reinstalling: npm install -g @overdeck/desktop");
    process.exit(1);
  }
}

// ─── Electron launch ──────────────────────────────────────────────────────────

/** Resolve the electron binary from the local node_modules. */
function resolveElectron() {
  const require = createRequire(import.meta.url);
  try {
    // The `electron` package exports its binary path as its module value.
    return require("electron");
  } catch (error) {
    // Since Electron 42 the first require downloads the binary, so this is
    // usually a network or permission failure, not a missing package (PAN-5702).
    if (error?.code === "MODULE_NOT_FOUND") {
      console.error("[overdeck] electron package not found.");
      console.error("  Try reinstalling: npm install -g @overdeck/desktop");
    } else {
      const electronDir = (() => {
        try {
          return dirname(require.resolve("electron/package.json"));
        } catch {
          return null;
        }
      })();
      console.error(`[overdeck] Could not get the Electron binary: ${error?.message ?? error}`);
      console.error("  Electron downloads its binary the first time it runs. Check your network connection,");
      console.error(electronDir
        ? `  then download it as the user who installed @overdeck/desktop: cd "${electronDir}" && npx install-electron --no`
        : "  then reinstall: npm install -g @overdeck/desktop");
    }
    process.exit(1);
  }
}

function launch() {
  checkNodeVersion();
  checkServerBundle();

  const electronBin = resolveElectron();
  const mainEntry = join(packageDir, "dist-electron", "main.js");

  const child = spawn(electronBin, [mainEntry], {
    stdio: "inherit",
    env: {
      ...process.env,
      // Ensure terminal rendering works correctly inside Claude Code / tmux.
      TERM: process.env.TERM || "xterm-256color",
      COLORTERM: process.env.COLORTERM || "truecolor",
      LANG: process.env.LANG || "en_US.UTF-8",
    },
  });

  child.on("error", (err) => {
    console.error("[overdeck] Failed to start:", err.message);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      // Propagate signal to caller.
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

launch();
