# Dependencies: updates and security findings

How Overdeck raises a dependency, which findings were repaired, and what the lock audit accepts (PAN-7804).

All workspaces share one `bun.lock`. What we bundle (the dashboard page, the server, the desktop app, the phone app) ships with the versions of that file. A person who installs `@overdeck/core` gets the dependencies of the server from npm, in the ranges of `package.json`. So a repair needs both: the version in the lock file and the new floor in `package.json`. `overrides` reach only this repository.

## Rules for every update

- Take only versions that are at least 7 days old.
- Take the smallest step that repairs a finding: the newest patch of the lowest minor that has the repair.
- The publisher stays the same. Name a new package, a new maintainer, a new install script and a new native part in the pull request, and look at it first.
- A jump over a major version has a commit of its own.
- The lock file changes only where it must.
- Read the release notes from our version to the new one. The pull request says in one line per package what changes for us.
- Look at a package of the page in pictures (light, dark, phone width), not only in tests.
- When `bun.lock` changes, the desktop build runs for macOS, Windows and Linux before the merge.

## Raise one package and nothing else

Do not delete the lines of a package from `bun.lock`: Bun then resolves everything again, and hundreds of packages move.

1. Set the new floor in each `package.json` that names the package.
2. Add the exact versions of all packages of this step to `overrides` in the root `package.json`, then run `bun install --lockfile-only --minimum-release-age=604800` (7 days in seconds).
3. Take these overrides out again and run the same command. The versions stay. Without steps 2 and 3, a range such as `^8.70.1` takes the newest version, not the one you chose.
4. A package with several majors in the lock file, such as `undici`, cannot use an override. The same is true when another package pins an exact version, such as Miniflare with `ws`. If the package has no dependencies, change the version and the `sha512` in its lock lines; `npm view undici@6.29.2 dist.integrity` prints the hash. Never do this for a package with dependencies: Bun does not check the ranges and accepts a wrong tree without a word.
5. Run `bun install --force --frozen-lockfile`. It must pass. `--force` matters: without it, Bun keeps the folder of each package whose own version did not change, and its links still point to the old versions. Your tests and your build would then use the old code.
6. `git diff bun.lock` names only the packages you expect.

`integrations/openclaw` has its own npm lock file. Put the exact version into `overrides` of its `package.json`, run `npm install --package-lock-only --before=<today - 7 days>`, take the override out, and run it again.

## The lock audit

`node scripts/clean-install-check.mjs --pack` judges three things with one list, `scripts/clean-install-exceptions.json`:

- **The clean install:** what a person gets who installs the package.
- **What is built in:** the packages in `dist`, which `npm audit` does not see (PAN-7824, [BUILD.md](BUILD.md)).
- **The lock file:** `bun audit` over all workspaces, with the build tools and everything we bundle.

It refuses each critical or high finding that no row names. It runs in CI on Linux when `package.json` or `bun.lock` changes, and in `pan release check`. With `--tarball` or `--version` it judges only the first two.

A row with `"lockOnly": true` is for a build tool, which never reaches a user. The clean install and the audit of what is built in ignore such a row, so the package is still refused there. A row with `"bundled": true` is for a package in `dist`. The lock audit uses all rows, and reports a `lockOnly` row as `STALE` when the finding is gone. Never give a package that ships a `lockOnly` row: raise it.

A row with `"until": "2027-01-03"` counts up to that day (UTC). After it the finding is refused again. Use it when the repaired version exists but is not 7 days old yet, and name the ticket that takes it.

## Critical and high findings, December 2026

Sorted by what matters: first what ships and gets foreign input, last what only we use. "Foreign input" is data that somebody else can write.

| Package | From → to | Ends up in | Foreign input | What was done |
| --- | --- | --- | --- | --- |
| `ws` | 8.21.3 → 8.23.4 | server, MCP relay | yes, from the internet | raised; the running relay is repaired only by its next deploy ([MCP-RELAY.md](MCP-RELAY.md)) |
| `undici` | 6.28.1 → 6.29.2, 7.29.1 → 7.30.5, 8.11.2 → 8.12.4 | server | yes, answers of GitHub and others | raised |
| `@modelcontextprotocol/sdk` | 1.30.1 → 1.32.3 | server | yes, Public MCP | raised |
| `zod` | 4.6.5 → 4.6.7 | server, through the MCP SDK | yes, Public MCP | raised |
| `body-parser`, `qs` | 2.3.0 → 2.4.0, 6.16.0 → 6.17.2 | server, through the MCP SDK | no: our routes do not use Express | raised |
| `parse5` | 8.0.1 → 8.1.1 | server (wiki artifacts), page | yes, HTML files | raised |
| `hast-util-raw` | 9.1.0 → 9.2.2 | page (Markdown previews) | yes, Markdown with HTML | raised; takes the old `parse5` 7.3.0 away |
| `dompurify` | 3.4.16 → 3.5.2 | page | yes, documents and diagrams | raised; a `null` result shows an empty document |
| `cross-spawn` | 7.0.6 → 7.1.2 | CLI and server, through `execa` | arguments, on Windows | raised |
| `sharp` | 0.35.4 → 0.35.5 | CLI, through `@huggingface/transformers` | no: we only embed text | raised, with its native `libvips` |
| `react-router`, `react-router-dom` | 7.18.4 → 7.18.8 | page, phone app | no: both flaws are in the server part | raised |
| `es-toolkit` | 1.52.0 → 1.53.2 | page, through Mermaid | no: Mermaid does not call `template` | raised |
| `form-data` | removed | server, through `dbus-next` | no | removed with `dbus-next` (PAN-7803) |
| `toml` | 5.0.1, and the older one in `effect` | server | no: nothing that ships reads TOML through `effect` | ours raised (PAN-7803); `effect`'s is not in `dist` and is on the list as `lockOnly` (PAN-7824) |
| `vite`, `postcss`, `source-map-js` | 8.3.1 → 8.3.8, 8.5.28 → 8.5.35, 1.2.1 → 1.3.0 | tools (page and phone build) | no | raised |
| `tar` | 7.5.22 → 7.5.24 | tools (desktop and phone build) | no: archives of Electron, Node.js and Capacitor | raised; the findings that are left need `tar` 8 and are on the list as `lockOnly` |
| `http-cache-semantics` | 4.2.0 → 4.3.0 | tools (desktop build) | no | raised |
| `wrangler`, `miniflare` | 4.146.0 → 4.172.1, 5.20261001.0-alpha → 5.20261207.1 | tools (Workers) | no | raised first, because Miniflare pins `undici`, `ws` and `sharp` |
| `minimatch` | 9.0.3 removed | tools (ESLint) | no | `@typescript-eslint` 6.21.0 → 8.70.1, which had pinned it |
| `@fastify/static` | 8.3.0 → 10.1.12 | tools (results page of `evalite`) | no | root override |
| `happy-dom` | 20.10.6 → 21.0.4 | tests | no | raised; the test setups take `Element.animate` away |

`tar` stays at 7 because in `tar` 8, `extract()` without a file is no stream any more, and `node-gyp` 12 pipes its download into it. Its rows end when `node-gyp` and `electron-builder` take `tar` 8 (PAN-7806).
