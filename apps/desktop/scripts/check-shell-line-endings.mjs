/**
 * Stops the Windows build when a packed shell file has a carriage return, because bash cannot run it (PAN-8131).
 *
 *   node scripts/check-shell-line-endings.mjs <folder>...
 *
 * A shell file ends in `.sh`, or its first line is a shebang of sh, bash, dash or zsh. `node_modules` is left
 * out: its files come from npm as they are. A folder that does not exist is an error.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SHELL_SHEBANG = /^#![^\r\n]*[/\s](?:ba|da|z)?sh(?=\s|$)/;

function* files(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") yield* files(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

const folders = process.argv.slice(2);
if (folders.length === 0) throw new Error("Name the folders to check.");

const broken = [];
for (const path of folders.flatMap((folder) => [...files(folder)])) {
  const text = readFileSync(path, "latin1");
  if (text.includes("\r") && (path.endsWith(".sh") || SHELL_SHEBANG.test(text))) broken.push(path);
}

if (broken.length > 0) {
  console.error("These shell files have CRLF line endings, so bash cannot run them. Add an eol=lf rule to .gitattributes:");
  for (const path of broken) console.error(`  ${path}`);
  process.exit(1);
}
