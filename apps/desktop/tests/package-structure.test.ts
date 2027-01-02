/**
 * Smoke tests for the npm-publishable package structure.
 *
 * Verifies that the required files and package.json fields are present
 * and correct for the `overdeck` npm package.
 */

import { spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { describe, expect, it } from "vitest";
import { scanImportClosure } from "../scripts/import-closure.mjs";

const desktopDir = Path.resolve(__dirname, "..");

function readPkg(): Record<string, unknown> {
  const raw = FS.readFileSync(Path.join(desktopDir, "package.json"), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("package.json", () => {
  it("registers macOS as a default-browser candidate: http/https and HTML documents (PAN-6050 D-17)", () => {
    const build = readPkg().build as { mac: { protocols: Array<{ schemes: string[]; role: string }>; extendInfo: { CFBundleDocumentTypes: Array<Record<string, unknown>> } } };
    const schemes = build.mac.protocols.flatMap((protocol) => protocol.schemes);
    expect(schemes).toEqual(expect.arrayContaining(["http", "https"]));
    expect(build.mac.protocols.every((protocol) => protocol.role === "Viewer")).toBe(true);
    expect(build.mac.extendInfo.CFBundleDocumentTypes).toContainEqual(
      expect.objectContaining({ CFBundleTypeRole: "Viewer", LSHandlerRank: "Alternate", LSItemContentTypes: expect.arrayContaining(["public.html"]) }),
    );
  });

  it("declares the overdeck:// scheme for macOS (PAN-6723)", () => {
    const build = readPkg().build as { mac: { protocols: Array<{ schemes: string[]; role: string }> } };
    expect(build.mac.protocols).toContainEqual(expect.objectContaining({ schemes: ["overdeck"], role: "Viewer" }));
  });

  it("has no rebuild step whose failure is hidden", () => {
    const pkg = readPkg() as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
      dependencies: Record<string, string>;
      build: Record<string, unknown>;
    };
    expect(pkg.scripts.postinstall).toBeUndefined();
    expect(pkg.build.afterPack).toBeUndefined();
    expect({ ...pkg.dependencies, ...pkg.devDependencies }["@electron/rebuild"]).toBeUndefined();
  });

  it("names only hook files that exist", () => {
    const build = readPkg().build as Record<string, unknown>;
    const hooks = ["beforePack", "afterExtract", "afterPack", "afterSign", "afterAllArtifactBuild"]
      .map((name) => build[name])
      .filter((value): value is string => typeof value === "string");
    expect(hooks.length).toBeGreaterThan(0);
    for (const hook of hooks) expect(FS.existsSync(Path.join(desktopDir, hook)), hook).toBe(true);
  });

  it("is not marked private (publishable)", () => {
    const pkg = readPkg();
    expect(pkg.private).toBeUndefined();
  });

  it("has name '@overdeck/desktop'", () => {
    const pkg = readPkg();
    expect(pkg.name).toBe("@overdeck/desktop");
  });

  it("has an overdeck-desktop bin entry pointing to bin/overdeck.mjs", () => {
    const pkg = readPkg();
    const bin = pkg.bin as Record<string, string> | undefined;
    expect(bin).toBeDefined();
    // The GUI shell's bin is `overdeck-desktop`; the plain `overdeck` command
    // is owned by @overdeck/core so the two never collide on a global install.
    expect(bin?.["overdeck-desktop"]).toBe("./bin/overdeck.mjs");
  });

  it("includes bin, dist-electron, server, and resources in files", () => {
    const pkg = readPkg();
    const files = pkg.files as string[] | undefined;
    expect(files).toBeDefined();
    expect(files).toContain("bin");
    expect(files).toContain("dist-electron");
    expect(files).toContain("server");
    expect(files).toContain("resources");
  });

  it("has engines.node >= 22", () => {
    const pkg = readPkg();
    const engines = pkg.engines as Record<string, string> | undefined;
    expect(engines?.node).toMatch(/>=\s*22/);
  });

  it("does not use Bun catalog: specifiers in devDependencies", () => {
    const pkg = readPkg();
    const devDeps = pkg.devDependencies as Record<string, string> | undefined;
    if (!devDeps) return;
    for (const [dep, version] of Object.entries(devDeps)) {
      expect(version, `${dep} must not use catalog: specifier`).not.toBe("catalog:");
    }
  });

  it("has a build:publish script", () => {
    const pkg = readPkg();
    const scripts = pkg.scripts as Record<string, string> | undefined;
    expect(scripts?.["build:publish"]).toBeDefined();
  });

  it("smoke-tests the built AppImage CLI before stamping Linux manifests", () => {
    const pkg = readPkg();
    const scripts = pkg.scripts as Record<string, string> | undefined;

    expect(scripts?.["dist:linux"]).toContain("electron-builder --linux AppImage");
    expect(scripts?.["dist:linux"]).toContain("node scripts/smoke-appimage-cli.mjs");
    expect(scripts?.["dist:linux"]?.indexOf("smoke-appimage-cli.mjs")).toBeLessThan(
      scripts?.["dist:linux"]?.indexOf("stamp-update-manifests.mjs") ?? -1,
    );
  });

  it("ships the staged CLI and preserves every existing extra resource", () => {
    const pkg = readPkg();
    const build = pkg.build as Record<string, unknown> | undefined;
    const extraResources = build?.extraResources as
      | Array<{ from?: string; to?: string; filter?: string[] }>
      | undefined;

    expect(extraResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: "drizzle", to: "drizzle" }),
        expect.objectContaining({ from: "sync-sources", to: "sync-sources" }),
        expect.objectContaining({
          from: "cli",
          to: "dist",
          filter: expect.arrayContaining(["**/*", "!**/*.map"]),
        }),
        expect.objectContaining({ from: "cli/package.json", to: "package.json" }),
        expect.objectContaining({ from: "server", to: "server" }),
        expect.objectContaining({ from: "resources", to: "resources" }),
      ]),
    );
  });
});

describe("bin/overdeck.mjs", () => {
  const binPath = Path.join(desktopDir, "bin/overdeck.mjs");

  it("exists", () => {
    expect(FS.existsSync(binPath)).toBe(true);
  });

  it("starts with a Node.js shebang", () => {
    const content = FS.readFileSync(binPath, "utf8");
    expect(content.startsWith("#!/usr/bin/env node")).toBe(true);
  });

  it("checks for server bundle before launching", () => {
    const content = FS.readFileSync(binPath, "utf8");
    expect(content).toContain("server.js");
  });

  it("resolves and uses the electron binary", () => {
    const content = FS.readFileSync(binPath, "utf8");
    expect(content).toContain('require("electron")');
  });
});

describe("scripts/build-for-publish.mjs", () => {
  it("exists", () => {
    const p = Path.join(desktopDir, "scripts/build-for-publish.mjs");
    expect(FS.existsSync(p)).toBe(true);
  });
});

describe("scripts/stamp-update-manifests.mjs", () => {
  it("converts the dist file URL before joining manifest paths", () => {
    const script = FS.readFileSync(
      Path.join(desktopDir, "scripts/stamp-update-manifests.mjs"),
      "utf8",
    );

    expect(script).toContain("fileURLToPath(new URL('../dist/', import.meta.url))");
    expect(script).not.toContain("distDir.pathname");
  });
});

describe("scripts/prepare-server-resources.mjs", () => {
  const scriptPath = Path.join(desktopDir, "scripts/prepare-server-resources.mjs");

  it("has a check that asks the staged spawn helper for a program (PAN-7253)", () => {
    const check = (helper: string) => spawnSync(process.execPath, [Path.join(desktopDir, "scripts/check-spawn-helper.mjs"), helper], { encoding: "utf8" });
    expect(check(Path.join(desktopDir, "../../src/lib/spawn-helper/spawn-helper.mjs"))).toMatchObject({ status: 0, stderr: "" });
    expect(check(Path.join(desktopDir, "no-such-helper.mjs")).status).toBe(1);
  });

  it("has a check that makes a keyring session (PAN-7803)", () => {
    // The check imports a .ts file. Node 22.16 and 22.17 do that only with this switch, later ones accept it too.
    const { status, stdout } = spawnSync(process.execPath, ["--experimental-strip-types", Path.join(desktopDir, "scripts/check-secret-session.mjs")], { encoding: "utf8" });
    expect({ status, stdout }).toEqual({ status: 0, stdout: "" });
  });

  it("stages and smoke-runs the packaged CLI runtime", () => {
    const script = FS.readFileSync(scriptPath, "utf8");

    expect(script).toContain('const cliDir = join(desktopDir, "cli")');
    expect(script).toContain('cpSync(distCli, join(cliDir, "cli")');
    expect(script).toContain('join(smokeRuntime, "cli/index.js")');
    expect(script).toContain("Staged CLI smoke run failed");
  });

  it("ships playwright-core and keeps playwright skipped (PAN-6050 D-19)", async () => {
    const { SERVER_SKIP_PACKAGES } = await import("../scripts/package-policy.mjs");
    expect(SERVER_SKIP_PACKAGES.has("playwright")).toBe(true);
    expect(SERVER_SKIP_PACKAGES.has("playwright-core")).toBe(false);
    const header = FS.readFileSync(scriptPath, "utf8").split("*/")[0]!;
    expect(header).toContain("playwright-core, the driver");
    expect(header).toContain("ships for native desktop tabs");
  });

  it("stages the full sync-sources tree instead of only hooks", () => {
    const script = FS.readFileSync(scriptPath, "utf8");

    expect(script).toContain('cpSync(join(repoRoot, "sync-sources"), hooksStageDir, { recursive: true })');
    expect(script).not.toContain('cpSync(join(repoRoot, "sync-sources", "hooks")');
  });

  it("finds packages loaded through an inlined createRequire(import.meta.url)(...) call (PAN-4645)", () => {
    const rootDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "overdeck-import-closure-"));
    try {
      FS.writeFileSync(
        Path.join(rootDir, "server.js"),
        'import { createRequire } from "node:module";\n' +
          'const SecretStream = createRequire(import.meta.url)("@hyperswarm/secret-stream");\n' +
          'const dh = createRequire(import.meta.url)("noise-handshake/dh");\n' +
          "export { SecretStream, dh };\n",
      );

      const { packages } = scanImportClosure(rootDir, ["server.js"]);

      expect(packages).toEqual(new Set(["@hyperswarm/secret-stream", "noise-handshake"]));
    } finally {
      FS.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("loads the Noise channel stack under Electron before packaging (PAN-4645)", () => {
    const script = FS.readFileSync(scriptPath, "utf8");

    expect(script).toContain("require('sodium-native'); require('noise-handshake'); require('@hyperswarm/secret-stream')");
  });

  it("includes chunks reachable only through bare side-effect imports", () => {
    const rootDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "overdeck-import-closure-"));
    try {
      FS.writeFileSync(Path.join(rootDir, "merge-agent.js"), 'import "./validation.js";\n');
      FS.writeFileSync(Path.join(rootDir, "validation.js"), "export {};\n");

      const { seen } = scanImportClosure(rootDir, ["merge-agent.js"]);

      expect(seen).toEqual(new Set(["merge-agent.js", "validation.js"]));
    } finally {
      FS.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("scripts/smoke-appimage-cli.mjs", () => {
  it("extracts the AppImage and runs its CLI under bundled Electron-as-Node", () => {
    const script = FS.readFileSync(
      Path.join(desktopDir, "scripts/smoke-appimage-cli.mjs"),
      "utf8",
    );

    expect(script).toContain('execFileSync(appImage, ["--appimage-extract"]');
    expect(script).toContain('"resources", "dist", "cli", "index.js"');
    expect(script).toContain('ELECTRON_RUN_AS_NODE: "1"');
    expect(script).toContain('[cliEntry, "--version"]');
  });
});

describe("desktop packaging dependencies (PAN-4200)", () => {
  it("pins electron-builder to the 26.x line", () => {
    const pkg = readPkg();
    const devDeps = pkg.devDependencies as Record<string, string> | undefined;
    expect(devDeps?.["electron-builder"]).toMatch(/^\^26\./);
  });

  it("pins @electron/notarize to the 3.x line", () => {
    const pkg = readPkg();
    const devDeps = pkg.devDependencies as Record<string, string> | undefined;
    expect(devDeps?.["@electron/notarize"]).toMatch(/^\^3\./);
  });

  it("pins electron to the exact version 45.8.2", () => {
    const pkg = readPkg();
    const devDeps = pkg.devDependencies as Record<string, string> | undefined;
    expect(devDeps?.electron).toBe("45.8.2");
  });

  it("keeps built-in notarization off in favor of the afterSign hook", () => {
    const pkg = readPkg();
    const build = pkg.build as Record<string, unknown> | undefined;
    const mac = build?.mac as Record<string, unknown> | undefined;
    expect(mac?.notarize).toBe(false);
    expect(build?.afterSign).toBe("scripts/notarize.cjs");
  });

  it("has no notarize-2-only tool option and still passes the API-key fields", () => {
    const script = FS.readFileSync(Path.join(desktopDir, "scripts/notarize.cjs"), "utf8");
    expect(script).not.toContain('tool: "notarytool"');
    expect(script).toContain("appleApiKey: APPLE_API_KEY");
  });

  it("sets a path-safe build.linux.executableName without touching mac/Windows naming", () => {
    // electron-builder 26's AppImage target rejects the scoped package name
    // ("@overdeck/desktop" sanitizes to "@overdeckdesktop"), but a top-level
    // build.executableName renames the mac .app bundle and the Windows
    // exe/install dir too (AppInfo applies it to every platform). Scoping it
    // to build.linux keeps the Linux fix without touching the other targets.
    const pkg = readPkg();
    const build = pkg.build as Record<string, unknown> | undefined;
    const linux = build?.linux as Record<string, unknown> | undefined;
    expect(linux?.executableName).toMatch(/^[a-zA-Z0-9._ -]+$/);
    expect(build?.executableName).toBeUndefined();
  });

  it("ships cli/node_modules and server/node_modules as their own extraResources entries", () => {
    // electron-builder's file matcher special-cases a directory literally
    // named "node_modules" sitting at the root of an extraResources "from"
    // and silently drops it, so "cli" -> "dist" and "server" -> "server"
    // alone never ship their node_modules. Each needs its own entry with
    // "node_modules" as the "from" root instead of a child of it.
    const pkg = readPkg();
    const build = pkg.build as Record<string, unknown> | undefined;
    const extraResources = build?.extraResources as
      | Array<{ from?: string; to?: string }>
      | undefined;

    expect(extraResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: "cli/node_modules", to: "dist/node_modules" }),
        expect.objectContaining({ from: "server/node_modules", to: "server/node_modules" }),
      ]),
    );
  });
});

describe("Windows installer (PAN-8227)", () => {
  it("has the files that unpack straight into the target folder, and lets electron-builder's template pick them up", () => {
    expect(FS.existsSync(Path.join(desktopDir, "build/installer.nsh"))).toBe(true);
    expect(FS.existsSync(Path.join(desktopDir, "build/extract-in-place.nsh"))).toBe(true);

    // `include` or `script` would replace build/installer.nsh, and `useZip` grows every update.
    const nsis = (readPkg().build as { nsis: Record<string, unknown> }).nsis;
    for (const option of ["include", "script", "useZip"]) expect(nsis).not.toHaveProperty(option);
  });
});
