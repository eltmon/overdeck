---
type: project
description: dist/ is code-split and a few bundles contain NUL bytes; check a
  string with grep -a across the whole dist/, never one entry file
created: 2026-12-18
updated: 2026-12-18
---

The build splits code into many chunk files: dist/dashboard/server.js imports hundreds of sibling chunks, so a symbol missing from server.js can still be deployed in a chunk. A few bundles, including dist/acp-host.js, contain NUL bytes, and plain grep treats them as binary: grep -c prints nothing and grep -rl skips the file even when the string is there.

**Why:** a negative grep on one bundle once led to a wrong "verified" report for a package that was broken, and a check of server.js alone once gave a false "fix not deployed".

**How to apply:** search the whole generation's dist/ with grep -rla <string> <dist-dir>, or read the file with Node (fs.readFileSync(f, 'utf8').includes(s)). To check a bundle's imports, run scripts/lint-dist-externals.mjs (it takes --root <dir>) instead of grepping.
