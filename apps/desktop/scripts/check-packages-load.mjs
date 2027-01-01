/**
 * Imports every dependency of the package.json beside this file, prints each one
 * that fails and ends with 1 then (PAN-8227). prepare-server-resources.mjs copies
 * it into a staged folder and runs it there under Electron: only a file in the
 * folder resolves packages the way the bundles beside it do.
 */

import { readFileSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";

// The build folder lies inside the repo, whose node_modules would answer for a
// file that the folder lacks. The installed app has only the folder.
const folder = new URL("./", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.startsWith("file:") && !result.url.startsWith(folder)) {
      throw Object.assign(new Error(`Cannot find module '${specifier}' inside the staged folder`), {
        code: context.conditions.includes("require") ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND",
      });
    }
    return result;
  },
});

// Packages without a main module: the module that stands for them.
const ENTRY = { "@modelcontextprotocol/sdk": "@modelcontextprotocol/sdk/server/index.js" };

const { dependencies = {} } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
let status = 0;
for (const name of Object.keys(dependencies)) {
  try {
    await import(ENTRY[name] ?? name);
  } catch (error) {
    writeSync(2, `[check-packages-load] ${name} does not load: ${error?.message ?? error}\n`);
    status = 1;
  }
}
// A loaded package can hold a timer or a socket open.
process.exit(status);
