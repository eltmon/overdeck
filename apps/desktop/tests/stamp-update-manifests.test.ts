/**
 * PAN-7821: the update manifests electron-builder writes, after our stamp script.
 * The script finds its inputs relative to itself, so it runs from a temporary tree
 * with the same folders.
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = join(__dirname, "../../..");
const SCRIPT = "apps/desktop/scripts/stamp-update-manifests.mjs";
const CONTRACT = "packages/contracts/src/update.ts";
const MANIFESTS = ["latest.yml", "latest-linux.yml", "latest-mac.yml", "beta-mac.yml"];

let tree = "";

const linesOf = async (name: string, key: string) =>
  (await readFile(join(tree, "apps/desktop/dist", name), "utf8")).split("\n").filter((line) => line.startsWith(`${key}:`));

beforeAll(async () => {
  tree = await mkdtemp(join(tmpdir(), "pan-7821-stamp-"));
  for (const file of [SCRIPT, CONTRACT]) {
    await mkdir(dirname(join(tree, file)), { recursive: true });
    await copyFile(join(repoRoot, file), join(tree, file));
  }
  await mkdir(join(tree, "apps/desktop/dist"), { recursive: true });
  for (const name of MANIFESTS) await writeFile(join(tree, "apps/desktop/dist", name), "version: 1.0.0\n");
});

afterAll(async () => {
  if (tree !== "") await rm(tree, { recursive: true, force: true });
});

describe("scripts/stamp-update-manifests.mjs", () => {
  it("holds macOS 12 back from the mac update, once, and leaves Linux and Windows alone", async () => {
    for (let run = 0; run < 2; run++) {
      execFileSync(process.execPath, [join(tree, SCRIPT)]);
      for (const name of ["latest-mac.yml", "beta-mac.yml"]) {
        expect(await linesOf(name, "minimumSystemVersion")).toEqual(["minimumSystemVersion: 22.0.0"]);
      }
      for (const name of ["latest.yml", "latest-linux.yml"]) {
        expect(await linesOf(name, "minimumSystemVersion")).toEqual([]);
      }
      for (const name of MANIFESTS) expect(await linesOf(name, "overdeckAgentProtocol")).toHaveLength(1);
    }
  });
});
