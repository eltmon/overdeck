/**
 * PAN-8390: the start check of the packaged app (scripts/check-app-starts.mjs). The start of a real app
 * runs in the Mac job of desktop-build.yml; here stand the parts that need no packaged app.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { appProcesses } from "../scripts/check-app-starts.mjs";

const script = join(__dirname, "../scripts/check-app-starts.mjs");

describe("appProcesses", () => {
  it("takes the app, a helper and the server, and leaves out the script and another app", () => {
    const bundle = ["", "Applications", "Overdeck.app"].join(sep);
    const inside = (...parts: string[]) => [bundle, "Contents", ...parts].join(sep);
    const app = inside("MacOS", "Overdeck");
    const helper = `${inside("Frameworks", "Overdeck Helper.app", "Contents", "MacOS", "Overdeck Helper")} --type=renderer`;
    const server = `${app} ${inside("Resources", "server", "server.js")}`;
    const output = [
      `  101 ${app}`,
      `  102 ${helper}`,
      `  103 ${server}`,
      `  104 node check-app-starts.mjs ${app} out`,
      `  105 ${bundle}.old${sep}Contents${sep}MacOS${sep}Overdeck`,
      "",
    ].join("\n");

    expect(appProcesses(output, bundle)).toEqual([
      { pid: 101, command: app },
      { pid: 102, command: helper },
      { pid: 103, command: server },
    ]);
  });
});

describe("checkAppStarts", () => {
  it("exits 1, names the step and keeps the reason when the app dies at once", async () => {
    const out = await mkdtemp(join(tmpdir(), "pan-8390-out-"));
    // Node.js refuses Playwright's options, so as the app it ends before it answers.
    const program = [
      `import { checkAppStarts } from ${JSON.stringify(pathToFileURL(script).href)};`,
      `process.exit(await checkAppStarts({ executable: process.execPath, out: ${JSON.stringify(out)}, portIsFree: async () => true }));`,
    ].join("\n");
    try {
      const failure = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], { timeout: 80_000 }).then(
        () => null,
        (error: { code: number; stdout: string }) => error,
      );

      expect(failure?.code).toBe(1);
      expect(failure?.stdout).toContain("ok port 7825 is free");
      expect(failure?.stdout).toContain("::error title=Mac app start::the app launches: ");
      expect(await readFile(join(out, "app.log"), "utf8")).toMatch(/the app launches: [\s\S]*bad option/);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }, 90_000);
});
