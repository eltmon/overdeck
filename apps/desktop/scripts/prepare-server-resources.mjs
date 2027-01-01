/**
 * Stage the dashboard server for desktop packaging (PAN-2561).
 *
 * The dashboard server build (src/dashboard/server/tsdown.config.ts) is
 * multi-entry and code-split: dist/dashboard/server.js statically imports
 * sibling rolldown chunks, and spawns the deacon/worker entries by path.
 * Shipping server.js alone (the pre-PAN-2561 packaging) can never boot.
 *
 * This script assembles the gitignored desktop packaging payload from the
 * repo-root build output:
 *   - dist/dashboard/*.js       → server/          (entry + full chunk graph)
 *   - dist/dashboard/public/    → server/public/
 *   - server/package.json       ({type: "module"} so the chunks load as ESM)
 *   - server/node_modules/ holding the runtime deps the bundle externalizes.
 *     The externals are DISCOVERED by scanning the reachable chunk graph for
 *     bare import specifiers (so a build-config change cannot silently ship a
 *     broken package), then installed at the repo's installed versions.
 *     @lydell/node-pty ships Node-API prebuilds, so the packaged server child
 *     can use the same platform package under stock Node and Electron.
 *   - dist/cli/ + chunk closure → cli/              (self-contained CLI runtime)
 *   - sync-sources/             → sync-sources/     (full sync payload, not hooks only)
 *
 * Deliberately skipped externals (apps/desktop/scripts/package-policy.mjs,
 * SERVER_SKIP_PACKAGES): bun-only modules (never imported under Node),
 * playwright (lazy import for artifact thumbnails, PAN-1645 — degrades
 * gracefully and would drag in browser binaries; playwright-core, the driver
 * without binaries, ships for native desktop tabs, PAN-6050 D-19, and is
 * forced in through SERVER_REQUIRED_PACKAGES because the scanner misses it,
 * PAN-6336), and
 * @huggingface/transformers, which would pull in onnxruntime (~720 MB,
 * PAN-5424). Neither server/ nor cli/ may hold it: Overdeck fetches it at the
 * first local embedding (src/lib/docs/transformers-package.ts, PAN-7650).
 *
 * Consumed by electron-builder extraResources ({from: "server", to: "server"})
 * and by build-for-publish.mjs for the npm package (npm pack includes
 * server/node_modules, so its size counts toward the npm tarball — see the
 * packaging guards).
 *
 * After each install, the files that the app never reads are removed
 * (prune-packages.mjs, PAN-8227) and every package is loaded once. With
 * --all-platforms, which the npm package uses, server/ keeps the native binaries
 * of every platform.
 *
 * Prerequisite: `npm run build` at the repo root.
 */

import { execFileSync, execSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import Module, { createRequire } from "node:module";
import * as OS from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanImportClosure } from "./import-closure.mjs";
import { HOOK_BUNDLES } from "../../../scripts/package-files.mjs";
import { findForbiddenPackages, SERVER_SKIP_PACKAGES, withRequiredServerPackages } from "./package-policy.mjs";
import { pruneUnreadPackageFiles } from "./prune-packages.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(__dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const distDashboard = join(repoRoot, "dist/dashboard");
const serverDir = join(desktopDir, "server");
const distRoot = join(repoRoot, "dist");
const cliDir = join(desktopDir, "cli");
const hostTarget = { platform: process.platform, arch: process.arch };
// The npm package is built once, on Linux, and runs on macOS and Windows too.
const serverTarget = process.argv.includes("--all-platforms") ? null : hostTarget;

// ─── Preflight ────────────────────────────────────────────────────────────────

if (!existsSync(join(distDashboard, "server.js"))) {
  console.error(`[prepare-server] Dashboard server not found: ${join(distDashboard, "server.js")}`);
  console.error("  Run 'npm run build' at the repo root first.");
  process.exit(1);
}
// PAN-7253: a plain script beside the bundle, which the server runs as its own process.
const SPAWN_HELPER = "spawn-helper.mjs";
if (!existsSync(join(distDashboard, SPAWN_HELPER))) {
  console.error(`[prepare-server] Spawn helper not found: ${join(distDashboard, SPAWN_HELPER)}`);
  console.error("  Run 'npm run build' at the repo root first.");
  process.exit(1);
}
if (!existsSync(join(distDashboard, "public/index.html"))) {
  console.error(`[prepare-server] Frontend assets not found: ${join(distDashboard, "public")}`);
  console.error("  Run 'npm run build' at the repo root first.");
  process.exit(1);
}

// ─── Copy chunk graph + static assets ─────────────────────────────────────────

rmSync(serverDir, { recursive: true, force: true });
mkdirSync(serverDir, { recursive: true });

// The tsdown config uses clean:false, so a long-lived local dist/dashboard can
// accumulate stale chunk hashes. Copying them is harmless (unreferenced); CI
// builds from a fresh checkout so the packaged graph is exact there.
const jsFiles = readdirSync(distDashboard, { withFileTypes: true }).filter(
  (entry) => entry.isFile() && entry.name.endsWith(".js"),
);
for (const entry of jsFiles) {
  cpSync(join(distDashboard, entry.name), join(serverDir, entry.name));
}
cpSync(join(distDashboard, SPAWN_HELPER), join(serverDir, SPAWN_HELPER));
console.log(`[prepare-server] Copied ${jsFiles.length} server chunks and the spawn helper → server/`);

cpSync(join(distDashboard, "public"), join(serverDir, "public"), { recursive: true });
console.log("[prepare-server] Copied frontend assets → server/public/");

// PAN-7824: the licence texts of the packages that are built into the bundles.
const LICENSES = "THIRD-PARTY-LICENSES.txt";
cpSync(join(distRoot, LICENSES), join(serverDir, LICENSES));

// First-boot database migration SQL. The server resolves it as
// <packageRoot>/drizzle/... where packageRoot is one level above the bundle
// dir (resources/ in the packaged app, the package root in the npm flavor).
// Without it, a machine with no existing ~/.overdeck database crash-loops on
// first launch (PAN-2570 field reports).
const drizzleDest = join(desktopDir, "drizzle");
rmSync(drizzleDest, { recursive: true, force: true });
cpSync(join(repoRoot, "drizzle"), drizzleDest, { recursive: true });
console.log("[prepare-server] Copied migration SQL → drizzle/");

// ─── Stage sync sources (PAN-2595, PAN-2768) ──────────────────────────────────
// Desktop installs never run `pan install`, so the dashboard provisions hooks
// at boot and `pan sync` reads skills, rules, agents, dev skills, and hooks from
// <packageRoot>/sync-sources. packageRoot is resources/ in the packaged app
// (extraResources maps sync-sources → sync-sources), so Sync Now needs the full
// tree. The hook bundles are not in it: they are build output, staged
// separately from dist/hooks/ below (PAN-6079).
const hooksStageDir = join(desktopDir, "sync-sources");
rmSync(hooksStageDir, { recursive: true, force: true });
cpSync(join(repoRoot, "sync-sources"), hooksStageDir, { recursive: true });
console.log("[prepare-server] Staged sync payload → sync-sources/");

const pinnedDependencies = (packages, label) => {
  const dependencies = {};
  for (const packageName of [...packages].sort()) {
    const manifestPath = join(repoRoot, "node_modules", packageName, "package.json");
    if (!existsSync(manifestPath)) {
      console.warn(`[prepare-server] Skipping '${packageName}' — imported by the ${label} but not installed at the repo root (matching pan up)`);
      continue;
    }
    dependencies[packageName] = JSON.parse(readFileSync(manifestPath, "utf8")).version;
  }
  return dependencies;
};

const installDependencies = (runtimeDir) => {
  execSync("npm install --omit=dev --no-audit --no-fund", {
    cwd: runtimeDir,
    stdio: "inherit",
  });
};

/** Ends the packaging when `runtimeDir` installed a package that the app must not ship, at any depth. */
const refuseForbiddenPackages = (runtimeDir, label) => {
  const found = findForbiddenPackages(join(runtimeDir, "node_modules"));
  if (found.length > 0) {
    console.error(`[prepare-server] ${label}/node_modules contains packages the desktop app must not ship: ${found.join(", ")}`);
    console.error("  These drag ~720 MB of onnxruntime into the npm tarball and the installers (PAN-5424, PAN-7650).");
    console.error("  Find the chunk that names them (scanImportClosure output) and load the package with loadTransformers (src/lib/docs/transformers-package.ts) instead.");
    process.exit(1);
  }
  console.log(`[prepare-server] Verified: ${label}/node_modules has no onnxruntime / @huggingface/transformers`);
};

const removeSourceMaps = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) removeSourceMaps(entryPath);
    else if (entry.isFile() && entry.name.endsWith(".map")) rmSync(entryPath);
  }
};

const pruneNodeModules = (runtimeDir, label, target) => {
  const { files, bytes } = pruneUnreadPackageFiles(join(runtimeDir, "node_modules"), target);
  console.log(`[prepare-server] Removed ${files} unread files (${(bytes / 1e6).toFixed(1)} MB) from ${label}/node_modules`);
};

const checkPackagesLoad = (runtimeDir, label) => {
  const script = join(runtimeDir, "check-packages-load.mjs");
  cpSync(join(__dirname, "check-packages-load.mjs"), script);
  try {
    execFileSync(createRequire(join(desktopDir, "package.json"))("electron"), [script], {
      cwd: runtimeDir,
      stdio: "inherit",
      timeout: 120_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    console.log(`[prepare-server] Verified: every package in ${label}/node_modules loads under Electron`);
  } catch (error) {
    console.error(`[prepare-server] the load check of ${label}/node_modules failed under Electron: ${error?.message ?? error}`);
    process.exitCode = 1;
  } finally {
    rmSync(script, { force: true });
  }
  if (process.exitCode) process.exit(process.exitCode);
};

// ─── Stage the PTY supervisor (PAN-2592) ──────────────────────────────────────
// Conversations and work agents wrap Claude in dist/pty-supervisor.js — a
// root-build artifact the server locates via resolvePtySupervisorScriptPath()
// (src/lib/channels/pty-supervisor-locate.ts). In the packaged layouts that
// resolver materializes server/supervisor/ into ${OVERDECK_HOME}/runtime/ and
// runs it under the HOST node (the tmux session outlives the app, and the
// AppImage mount is transient), so the vendored node-pty must keep its
// stock-Node multiarch prebuilds — do NOT reuse the Electron-ABI rebuild the
// dashboard server gets below, and do NOT name the vendor dir node_modules
// (npm pack strips nested node_modules from the npx flavor).
if (!existsSync(join(repoRoot, "dist/pty-supervisor.js"))) {
  console.error("[prepare-server] dist/pty-supervisor.js not found — run 'npm run build' at the repo root first.");
  process.exit(1);
}
const supervisorDir = join(serverDir, "supervisor");
mkdirSync(supervisorDir, { recursive: true });

// Walk the supervisor's relative-import closure over repo dist/ (the root
// build is code-split; shipping the entry alone cannot boot).
const { seen: supervisorSeen, packages: supervisorExternals } = scanImportClosure(distRoot, ["pty-supervisor.js"]);
for (const file of supervisorSeen) {
  cpSync(join(repoRoot, "dist", file), join(supervisorDir, file));
}

// Guard: the supervisor must stay runnable from the vendored tree alone. A
// build change that adds a new external would ship a supervisor that cannot
// boot on user machines — fail the build instead of shipping it.
const SUPERVISOR_ALLOWED_EXTERNALS = new Set(["@lydell/node-pty"]);
const unexpectedExternals = [...supervisorExternals].filter((name) => !SUPERVISOR_ALLOWED_EXTERNALS.has(name));
if (unexpectedExternals.length > 0) {
  console.error(`[prepare-server] pty-supervisor gained unvendored externals: ${unexpectedExternals.join(", ")}`);
  console.error("  Vendor them in supervisor staging (and pty-supervisor-locate.ts) or bundle them into the artifact.");
  process.exit(1);
}
for (const packageName of supervisorExternals) {
  const packageDir = join(repoRoot, "node_modules", packageName);
  if (!existsSync(packageDir)) {
    console.error(`[prepare-server] Supervisor external '${packageName}' is not installed at the repo root.`);
    process.exit(1);
  }
  cpSync(packageDir, join(supervisorDir, "vendor", packageName), { recursive: true, dereference: true });
  const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const packageRequire = createRequire(realpathSync(join(packageDir, "package.json")));
  for (const optionalName of Object.keys(packageJson.optionalDependencies ?? {})) {
    let optionalEntry;
    try {
      optionalEntry = packageRequire.resolve(optionalName);
    } catch {
      continue; // Only the current platform's optional prebuild is installed.
    }
    let optionalDir = dirname(optionalEntry);
    while (optionalDir !== dirname(optionalDir) && !existsSync(join(optionalDir, "package.json"))) {
      optionalDir = dirname(optionalDir);
    }
    cpSync(optionalDir, join(supervisorDir, "vendor", optionalName), { recursive: true, dereference: true });
  }
}
console.log(
  `[prepare-server] Staged pty-supervisor (${supervisorSeen.size} chunks, vendored: ${[...supervisorExternals].join(", ") || "none"}) → server/supervisor/`,
);

// Smoke-run the supervisor in its MATERIALIZED form (vendor/ → node_modules/,
// isolated from the repo's node_modules so resolution can't silently fall back
// to it): a bare invocation must reach the usage error (exit 2), proving the
// chunk graph is complete and the vendored node-pty native import loads under
// the build host's node. Anything else means the packaged supervisor cannot
// boot on user machines — fail the build. Mirrors
// materializePtySupervisorRuntime() in src/lib/channels/pty-supervisor-locate.ts.
{
  const smokeDir = join(OS.tmpdir(), `overdeck-supervisor-smoke-${process.pid}`);
  rmSync(smokeDir, { recursive: true, force: true });
  mkdirSync(smokeDir, { recursive: true });
  for (const name of readdirSync(supervisorDir)) {
    if (name === "vendor") continue;
    cpSync(join(supervisorDir, name), join(smokeDir, name));
  }
  cpSync(join(supervisorDir, "vendor"), join(smokeDir, "node_modules"), { recursive: true });
  // realpath the entry: on macOS tmpdir is /var/folders → /private/var, and
  // the supervisor's run-as-main guard compares import.meta.url (canonical)
  // against argv[1] (as given) — a symlinked path exits 0 without running.
  const smokeEntry = realpathSync(join(smokeDir, "pty-supervisor.js"));
  let smokeStatus = 0;
  let smokeOutput = "";
  try {
    execSync(`node ${JSON.stringify(smokeEntry)}`, { stdio: "pipe" });
  } catch (error) {
    smokeStatus = error?.status ?? -1;
    smokeOutput = String(error?.stderr ?? error);
  }
  rmSync(smokeDir, { recursive: true, force: true });
  if (smokeStatus !== 2) {
    console.error(`[prepare-server] Materialized pty-supervisor smoke run returned exit ${String(smokeStatus)} — expected the usage error (2).`);
    if (smokeOutput) console.error(smokeOutput);
    process.exit(1);
  }
  console.log("[prepare-server] Verified: materialized pty-supervisor boots to its usage error under host node");
}

// ─── Discover externalized runtime deps ───────────────────────────────────────
// Walk the chunk graph reachable from the build's entry points and collect
// bare import specifiers. dist/dashboard may contain stale chunks from prior
// builds (tsdown clean:false), so only reachable files count.

const ENTRY_POINTS = [
  "server.js",
  "deacon.js",
  "dashboard-db-worker.js",
  "checkpoint-worker.js",
  "memory-fts-worker.js",
  "explorer-watch-child.js",
];
const { seen, packages: scannedPackages } = scanImportClosure(serverDir, ENTRY_POINTS, SERVER_SKIP_PACKAGES);
// PAN-6336: add the packages the scanner cannot see (playwright-core) before pinning.
const packages = withRequiredServerPackages(scannedPackages);

// Pin each external to the version actually installed at the repo root, so
// the packaged server runs exactly what `pan up` runs. An external the root
// doesn't have installed is one the live server also runs without (e.g. ws's
// optional try/catch-guarded bufferutil) — skip it for parity.
const dependencies = pinnedDependencies(packages, "bundle");
console.log(
  `[prepare-server] Externalized deps (${seen.size} reachable chunks): ${Object.entries(dependencies)
    .map(([name, version]) => `${name}@${version}`)
    .join(", ")}`,
);

// ─── Install externals; rebuild node-pty for the Electron ABI ─────────────────

const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
if (typeof rootPkg.version !== "string" || !rootPkg.version) {
  console.error("[prepare-server] Repo-root package.json has no version — cannot stamp the server stub");
  process.exit(1);
}

const desktopPkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8"));
if (!(desktopPkg.devDependencies?.electron ?? desktopPkg.dependencies?.electron)) {
  console.error("[prepare-server] Cannot determine the Electron version from apps/desktop/package.json");
  process.exit(1);
}

writeFileSync(
  join(serverDir, "package.json"),
  `${JSON.stringify(
    {
      name: "@overdeck/desktop-server",
      // The dashboard's readPackageVersion() resolves the app version from the
      // nearest package.json above the bundle — this stub is that file in both
      // the packaged and npx layouts, so it must carry the version (PAN-2591).
      version: rootPkg.version,
      private: true,
      type: "module",
      dependencies,
    },
    null,
    2,
  )}\n`,
);

console.log("[prepare-server] Installing externalized deps...");
installDependencies(serverDir);

refuseForbiddenPackages(serverDir, "server");
pruneNodeModules(serverDir, "server", serverTarget);

const desktopRequire = Module.createRequire(join(desktopDir, "package.json"));

// Break any remaining intra-tree hardlinks the same way: rewrite multi-link
// files as independent copies so `npm pack` never emits hard-link tar entries.
const breakHardLinks = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      breakHardLinks(entryPath);
    } else if (entry.isFile() && statSync(entryPath).nlink > 1) {
      const content = readFileSync(entryPath);
      const mode = statSync(entryPath).mode;
      rmSync(entryPath);
      writeFileSync(entryPath, content, { mode });
    }
  }
};
breakHardLinks(serverDir);

// @lydell/node-pty uses Node-API prebuilds, so one binary works across the
// supported Node and Electron runtimes without an ABI-specific rebuild. Load
// it under the actual Electron binary (ELECTRON_RUN_AS_NODE needs no display)
// so packaging fails before release if the platform prebuild is absent.
try {
  const electronBinary = desktopRequire("electron");
  execSync(`"${electronBinary}" -e "require('@lydell/node-pty')"`, {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  console.log("[prepare-server] Verified: @lydell/node-pty loads under Electron");
} catch (error) {
  if (error?.status) {
    console.error("[prepare-server] @lydell/node-pty failed to load under Electron.");
    process.exit(1);
  }
  // PAN-5702: since Electron 42, require("electron") downloads the binary on first use, so a
  // throw here is a failed download, not a missing optional tool. Never ship without the check.
  console.error(`[prepare-server] could not get the Electron binary for the ABI load check: ${error?.message ?? error}`);
  process.exit(1);
}

// PAN-7253: the packaged server starts its helper with Electron as Node. One request through the staged script
// proves that this Electron takes the helper's flags and runs it.
try {
  execFileSync(desktopRequire("electron"), [join(__dirname, "check-spawn-helper.mjs"), join(serverDir, SPAWN_HELPER)], {
    stdio: "inherit",
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  console.log("[prepare-server] Verified: the spawn helper answers under Electron");
} catch (error) {
  console.error(`[prepare-server] the spawn helper does not answer under Electron: ${error?.message ?? error}`);
  process.exit(1);
}

// PAN-7803: the server reads the Linux keyring with the crypto library of Electron, which is not that of Node.
try {
  execFileSync(desktopRequire("electron"), [join(__dirname, "check-secret-session.mjs")], {
    stdio: "inherit",
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  console.log("[prepare-server] Verified: the keyring session works under Electron");
} catch (error) {
  console.error(`[prepare-server] the keyring session does not work under Electron: ${error?.message ?? error}`);
  process.exit(1);
}

// The secure-channel stack (PAN-4645 D-4645-2) reaches sodium-native's Node-API
// prebuilds through require-addon; load it under Electron the same way so a
// missing platform prebuild fails packaging, not the first machine link.
try {
  const electronBinary = desktopRequire("electron");
  execSync(
    `"${electronBinary}" -e "require('sodium-native'); require('noise-handshake'); require('@hyperswarm/secret-stream')"`,
    { cwd: serverDir, stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
  );
  console.log("[prepare-server] Verified: the Noise channel stack (sodium-native) loads under Electron");
} catch (error) {
  if (error?.status) {
    console.error("[prepare-server] sodium-native / noise-handshake / @hyperswarm/secret-stream failed to load under Electron.");
    process.exit(1);
  }
  console.error(`[prepare-server] could not get the Electron binary for the Noise stack load check: ${error?.message ?? error}`);
  process.exit(1);
}

checkPackagesLoad(serverDir, "server");

// ─── Stage the pan CLI runtime (PAN-2768) ────────────────────────────────────

const distCli = join(distRoot, "cli");
if (!existsSync(join(distCli, "index.js"))) {
  console.error("[prepare-server] dist/cli/index.js not found — run 'npm run build' at the repo root first.");
  process.exit(1);
}

rmSync(cliDir, { recursive: true, force: true });
mkdirSync(cliDir, { recursive: true });
cpSync(distCli, join(cliDir, "cli"), {
  recursive: true,
  filter: (source) => !source.endsWith(".map"),
});

// PAN-6079: hook bundles are build output in dist/hooks/. extraResources maps
// cli/ to resources/dist/, so provisioning finds them at <packageRoot>/dist/hooks.
const distHooks = join(distRoot, "hooks");
for (const bundle of HOOK_BUNDLES) {
  if (!existsSync(join(repoRoot, bundle))) {
    console.error(`[prepare-server] ${bundle} not found — run 'npm run build' at the repo root first.`);
    process.exit(1);
  }
}
cpSync(distHooks, join(cliDir, "hooks"), { recursive: true });
console.log("[prepare-server] Staged hook bundles → cli/hooks/");

// PAN-8322: the launcher starts these by path (<packageRoot>/dist/<host>), so no import of the CLI names them.
// Without them no conversation with Codex, Antigravity or another ACP agent, or Prime Agent starts in the app.
const AGENT_HOSTS = ["codex-app-server-host.js", "acp-host.js", "prime-agent-host.js"];
const { seen: cliSeen, packages: cliPackages } = scanImportClosure(distRoot, ["cli/index.js", ...AGENT_HOSTS]);
for (const file of cliSeen) {
  if (file.startsWith(`cli${OS.platform() === "win32" ? "\\" : "/"}`)) continue;
  const destination = join(cliDir, file);
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(join(distRoot, file), destination);
}

const cliDependencies = pinnedDependencies(cliPackages, "CLI bundle");
writeFileSync(
  join(cliDir, "package.json"),
  `${JSON.stringify(
    {
      name: "@overdeck/desktop-cli",
      version: rootPkg.version,
      private: true,
      type: "module",
      dependencies: cliDependencies,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `[prepare-server] Staged pan CLI (${cliSeen.size} reachable chunks): ${Object.entries(cliDependencies)
    .map(([name, version]) => `${name}@${version}`)
    .join(", ")}`,
);
console.log("[prepare-server] Installing CLI externalized deps...");
installDependencies(cliDir);
refuseForbiddenPackages(cliDir, "cli");
removeSourceMaps(cliDir);
pruneNodeModules(cliDir, "cli", hostTarget);
checkPackagesLoad(cliDir, "cli");

{
  const smokeRoot = mkdtempSync(join(OS.tmpdir(), "overdeck-cli-smoke-"));
  const smokeRuntime = join(smokeRoot, "runtime");
  const smokeHome = join(smokeRoot, "home");
  cpSync(cliDir, smokeRuntime, { recursive: true });
  // Electron exposes the app manifest at resources/package.json while
  // extraResources maps this staged tree to resources/dist/. The CLI reads
  // its version from that package root, but resolves externals from
  // resources/dist/node_modules.
  cpSync(join(cliDir, "package.json"), join(smokeRoot, "package.json"));
  mkdirSync(smokeHome, { recursive: true });
  try {
    execFileSync(process.execPath, [join(smokeRuntime, "cli/index.js"), "--version"], {
      cwd: smokeRuntime,
      stdio: "pipe",
      env: { ...process.env, OVERDECK_HOME: smokeHome },
    });
    // A host without arguments must come as far as its own complaint about them.
    for (const host of AGENT_HOSTS) {
      const { OVERDECK_AGENT_ID: _agent, ...env } = process.env;
      const { stderr } = spawnSync(process.execPath, [join(smokeRuntime, host)], {
        cwd: smokeRuntime,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...env, OVERDECK_HOME: smokeHome },
      });
      if (!/^Error: .* (?:host requires|is required for) /m.test(stderr)) {
        console.error(`[prepare-server] the staged ${host} does not start: ${stderr}`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`[prepare-server] Staged CLI smoke run failed with exit ${String(error?.status ?? -1)}.`);
    if (error?.stderr) console.error(String(error.stderr));
    process.exitCode = 1;
  } finally {
    rmSync(smokeRoot, { recursive: true, force: true });
  }
  if (process.exitCode) process.exit(process.exitCode);
  console.log("[prepare-server] Verified: the staged pan CLI and the agent hosts boot from an isolated temp directory");
}

console.log("[prepare-server] Done. server/ and cli/ are ready for packaging.");
