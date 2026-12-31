/**
 * Removes the package files that the packaged app never reads from a staged
 * node_modules folder (PAN-8227): type declarations, TypeScript sources, source
 * maps, docs, packages that only a browser or a type checker reads, and native
 * binaries of other platforms. Imported by prepare-server-resources.mjs and by
 * tests/unit/scripts/desktop-package-policy.test.ts.
 */

import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// onnxruntime-web: transformers.node.mjs holds its own copy and loads onnxruntime-node.
const UNREAD_PACKAGE = /(?:^|\/node_modules\/)(?:onnxruntime-web|undici-types|@types\/[^/]+)\//;
const TYPES_AND_SOURCES = /\.(?:ts|mts|cts|map|flow)$/;
const DOCS = /\.(?:md|markdown|mdx)$/i;
const LICENCE_NAME = /license|licence|copying|notice/i;
const CODE = /\.(?:js|mjs|cjs|ts|mts|cts|map|json|wasm)$/;
const SYSTEMS = new Set(["android", "darwin", "ios", "linux", "win32"]);

/**
 * True when a folder of native binaries is for another system or CPU than the
 * target. `cpus` can name several, as in a universal `darwin-x64+arm64` build.
 */
const isOtherPlatform = (system, cpus, target) =>
  SYSTEMS.has(system) && (system !== target.platform || !cpus.split("+").includes(target.arch));

const isOtherPlatformBinary = (path, target) => {
  const prebuild = path.match(/(?:^|\/)prebuilds\/([^/]+)\//);
  if (prebuild) {
    const [system, cpus = ""] = prebuild[1].split("-");
    return isOtherPlatform(system, cpus, target);
  }
  const onnx = path.match(/(?:^|\/)onnxruntime-node\/bin\/napi-v\d+\/([^/]+)\/([^/]+)\//);
  return onnx !== null && isOtherPlatform(onnx[1], onnx[2], target);
};

/**
 * `path` is a file's path below a node_modules folder, with `/` separators.
 * `target` is `{ platform, arch }`, or null to keep the binaries of every platform.
 */
export const isUnreadPackageFile = (path, target) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (LICENCE_NAME.test(name) && !CODE.test(name)) return false;
  if (UNREAD_PACKAGE.test(path) || TYPES_AND_SOURCES.test(name) || DOCS.test(name)) return true;
  return target !== null && isOtherPlatformBinary(path, target);
};

/**
 * Deletes the unread files and the folders that become empty. Returns the number
 * of files and bytes that it deleted.
 */
export const pruneUnreadPackageFiles = (nodeModulesDir, target) => {
  const deleted = { files: 0, bytes: 0 };
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const entryPath = join(dir, entry.name);
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        const before = deleted.files;
        walk(entryPath, `${path}/`);
        if (deleted.files > before && readdirSync(entryPath).length === 0) rmdirSync(entryPath);
      } else if (isUnreadPackageFile(path, target)) {
        deleted.bytes += lstatSync(entryPath).size;
        deleted.files += 1;
        rmSync(entryPath);
      }
    }
  };
  walk(nodeModulesDir, "");
  return deleted;
};
