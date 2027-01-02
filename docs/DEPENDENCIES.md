# Dependencies: updates and security findings

How Overdeck raises a dependency, which findings were repaired, and what the lock audit accepts (PAN-7804, PAN-7805).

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
4. A package with several majors in the lock file, such as `undici`, cannot use an override. The same is true when another package pins an exact version, such as Miniflare with `ws`. If the package has no dependencies, change the version and the `sha512` in its lock lines; `npm view undici@6.29.2 dist.integrity` prints the hash. Never do this for a package with dependencies: Bun does not check the ranges and accepts a wrong tree without a word. If the new version is the one that the top-level line of the package already has, delete the nested line instead, with its blank line: a plain `bun install` removes it, so every workspace would get a changed `bun.lock`.
5. Run `bun install --force --frozen-lockfile`. It must pass. `--force` matters: without it, Bun keeps the folder of each package whose own version did not change, and its links still point to the old versions. Your tests and your build would then use the old code. `pan release` runs this command itself before it builds.
6. `git diff bun.lock` names only the packages you expect.

Traps:

- `--frozen-lockfile` together with `--lockfile-only` checks nothing: it writes the file. To check without an install, use `bun install --frozen-lockfile --dry-run`.
- `@huggingface/transformers` has its version in two places: the devDependency in `package.json` and `TRANSFORMERS_VERSION` in `src/lib/docs/transformers-package.ts`. Raise both together, and write no `^`; `transformers-package.test.ts` fails when they differ. Users get the package at their first local embedding, not with `@overdeck/core` (PAN-7650). So the clean install no longer sees it; the audit of the lock file does.
- `esbuild` is in the lock several times: give it no override.
- `@types/bun` needs `bun-types` in the overrides, at the same version.
- TypeScript loads no `@types` package unless `types` names it. A new `tsconfig.json` must name its `types`: `["node"]` for code that runs on Node, `["vite/client"]` for a page, `[]` where the code needs none.
- TypeScript and `@effect/language-service` move in one commit. The service patches the compiler, and the patch writes through hard links into Bun's cache, which all checkouts on the computer share. A new compiler with the old service would be patched wrong for each of them ([EFFECT-DIAGNOSTICS.md](EFFECT-DIAGNOSTICS.md#patching-typescript)).
- `madge` brings `detective-typescript`, which would keep an older `@typescript-eslint/typescript-estree` beside the new parser. For the first lock run, put `typescript-estree`, `types`, `visitor-keys`, `project-service` and `tsconfig-utils` (all `@typescript-eslint/`) into `overrides` too, at the version of the parser.
- `tsdown` and `vite` both bring `rolldown`. Raise them so that both ranges take the same version: `bun.lock` must hold one `rolldown`, and `tsdown` must not ask for a newer minor than Vite.
- The types of `inquirer` accept an unknown prompt `type`, such as `list`, which then throws at runtime. Ask through `src/cli/prompt.ts`, which names the types we use.
- `inquirer` throws `ExitPromptError` on Ctrl+C, Ctrl+D and closed input. `src/cli/prompt.ts` ends the command with 130.
- `electron-builder-squirrel-windows` does not follow an override. For one lock run add it to the `devDependencies` of `apps/desktop`, then take it out and lock again.
- The page packages need `@radix-ui/react-dialog` in the overrides (it comes through `cmdk`); otherwise there are two versions of the layer code, and Escape can close the wrong one.
- Vitest keeps the resolved path of a package in its module cache. To compare two versions of a package, run it with `--fsModuleCache=false`.
- Before you raise a package, search for every file of ours that imports it, and run the tests of all of them. `useVirtualList.ts` repeats a rule of `@tanstack/react-virtual` and must be compared with each new version.
- An optional peer that is missing gives no error. `@pierre/theming` imports `shiki/core` but names `shiki` only as an optional peer, so our page names it. Without it Vite writes a chunk that throws `Could not resolve`, and the page reloads again and again. Look at the built page, not only at the build.
- Monaco drops things without an error. With each new version, compare the features of the Context page (find, links, right-click menu, folding), because a language import brings none of them, and look for new size variables: search the `.css` and `.js` files of its `esm/vs` for `var(--vscode-` and add what is new to `src/dashboard/frontend/src/lib/monaco-sizes.css`.
- The type-check does not see a new script name or a new rule for column widths in `@betteroffice/*`. With each new version, open a Word file with Thai text and drag a column of an Excel file whose standard font is not Calibri; `tests/pan-7817-office-files.spec.ts` of the page does both.

`integrations/openclaw` has its own npm lock file. Put the exact version into `overrides` of its `package.json`, run `npm install --package-lock-only --before=<today - 7 days>`, take the override out, and run it again.

## Take a package out

1. Search all files of ours for the package name: imports, `vi.mock` calls, build configuration such as `deps.neverBundle`, and docs. A package that only came with it can be imported too.
2. Take the entry out of each `package.json` that names it, then run `bun install --lockfile-only --minimum-release-age=604800` and `bun install --force --frozen-lockfile`.
3. No `name@version` in `bun.lock` may be new. Many `+` lines in the diff are normal: Bun moves another copy to the top level when the old one goes.

## Take a group back

Tried on 2026-12-28 for services, tools and page of [the updates of December 2026](#minor-and-patch-updates-december-2026). Tools and page came back with a plain `git revert`, and every version was as before. Services had a conflict in `bun.lock`; steps 2 and 3 solved it.

1. `git revert <commit>` of the group. If there is no conflict, go to step 4.
2. If only `bun.lock` conflicts, keep the reverted `package.json` files and take the current `bun.lock`: `git checkout HEAD -- bun.lock`.
3. Put the **old** versions of the group into `overrides` in the root `package.json`, run `bun install --lockfile-only --minimum-release-age=604800`, take them out, and run it again. Then `git add` the files and `git revert --continue`.
4. Compare the versions in `bun.lock` with those before the group, also after a clean revert: Bun accepts a wrong one without a word.
5. `bun install --frozen-lockfile --dry-run --ignore-scripts` must pass. Then run `bun install --force --frozen-lockfile`.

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
| `js-yaml` | 4.3.2 → 4.3.3 | CLI, server, desktop app | yes, such as the `.pan.yaml` of a project | raised (PAN-8336) |
| `body-parser`, `qs` | 2.3.0 → 2.4.0, 6.16.0 → 6.17.2 | server, through the MCP SDK | no: our routes do not use Express | raised |
| `parse5` | 8.0.1 → 8.1.1 | server (wiki artifacts), page | yes, HTML files | raised |
| `hast-util-raw` | 9.1.0 → 9.2.2 | page (Markdown previews) | yes, Markdown with HTML | raised; takes the old `parse5` 7.3.0 away |
| `dompurify` | 3.4.16 → 3.5.2 | page | yes, documents and diagrams | raised; a `null` result shows an empty document |
| `cross-spawn` | 7.0.6 → 7.1.2 | CLI and server, through the MCP SDK, until PAN-7811 also through `execa` | arguments, on Windows | raised |
| `sharp` | 0.35.4 → 0.35.5 | CLI, through `@huggingface/transformers` | no: we only embed text | raised, with its native `libvips` |
| `react-router`, `react-router-dom` | 7.18.4 → 7.18.8 | page, phone app | no: both flaws are in the server part | raised |
| `es-toolkit` | 1.52.0 → 1.53.2 | page, through Mermaid | no: Mermaid does not call `template` | raised |
| `form-data` | removed | server, through `dbus-next` | no | removed with `dbus-next` (PAN-7803) |
| `toml` | 5.0.1, and the older one in `effect` | server | no: nothing that ships reads TOML through `effect` | ours raised (PAN-7803); the one of `effect` is gone since `effect` 4.2.2, which has its own parser (PAN-4551) |
| `vite`, `postcss`, `source-map-js` | 8.3.1 → 8.3.8, 8.5.28 → 8.5.35, 1.2.1 → 1.3.0 | tools (page and phone build) | no | raised |
| `tar` | 7.5.22 → 7.5.24 | tools (desktop and phone build) | no: archives of Electron, Node.js and Capacitor | raised; the findings that are left need `tar` 8 and are on the list as `lockOnly` |
| `http-cache-semantics` | 4.2.0 → 4.3.0 | tools (desktop build) | no | raised |
| `wrangler`, `miniflare` | 4.146.0 → 4.172.1, 5.20261001.0-alpha → 5.20261207.1 | tools (Workers) | no | raised first, because Miniflare pins `undici`, `ws` and `sharp` |
| `ws` of `miniflare` | 8.23.1 → 8.23.4 | tools (Workers) | no | Miniflare pins 8.23.1, so its own lock line is taken out and it uses our `ws` (PAN-8336) |
| `minimatch` | 9.0.3 removed | tools (ESLint) | no | `@typescript-eslint` 6.21.0 → 8.70.1, which had pinned it |
| `@fastify/static` | 8.3.0 → 10.1.12 | tools (results page of `evalite`) | no | root override |
| `happy-dom` | 20.10.6 → 21.0.4 | tests | no | raised; the test setups take `Element.animate` away |

`tar` stays at 7 because in `tar` 8, `extract()` without a file is no stream any more, and `node-gyp` 12 pipes its download into it. Its rows end when `node-gyp` and `electron-builder` take `tar` 8 (PAN-7806).

## Minor and patch updates, December 2026

Seven groups, one commit each (PAN-7805). Every version was at least 7 days old on 2026-12-28.

| Group | Package | From → to | What changes for us |
| --- | --- | --- | --- |
| Services | `wrangler` | 4.172.1 → 4.176.2 | needs Node 22.19 on a development machine; the Workers change only with their next deploy |
| Services | `miniflare`, `@cloudflare/workers-types` | 5.20261207.1, 5.20261002.1 → 5.20261217.1 | newer `workerd` in the tests; brings `undici` 8.13.1 of its own |
| Services | `esbuild` | 0.28.1 → 0.28.2 | one version for the web pages of links and share |
| Tools | `vite` | 8.3.8 → 8.4.5 | Rolldown 1.5.1; the first load of the page is 1.3 % smaller |
| Tools | `@vitejs/plugin-react` | 6.1.2 → 6.3.1 | nothing |
| Tools | `autoprefixer` | 10.6.1 → 10.7.1 | newer browser data |
| Tools | `tsx` | 4.23.15 → 4.23.16 | nothing |
| Tools | `@napi-rs/canvas` | 1.0.9 → 1.2.1 | native; one copy in the lock file, not two |
| Tools | `@testing-library/user-event` | 14.6.7 → 14.6.15 | tests only |
| Tools | `@types/react`, `@types/ws`, `@types/bun`, `@types/sql.js` | 19.3.0 → 19.3.4, 8.18.1 → 8.18.2, 1.4.2 → 1.5.0, 1.4.11 → 1.16.1 | types only |
| Browser | `playwright`, `playwright-core`, `@playwright/test` | 1.63.0 → 1.66.1 | Chromium 153 → 161; password prompts, cookie import and agent snapshots needed repairs of ours |
| Server | `drizzle-orm` | 0.45.3 → 0.45.4 | nothing: the repair is for `postgres-js` |
| Server | `@huggingface/transformers` | 4.3.0 → 4.3.2 | a failed model download no longer hangs |
| Server | `tldts` | 7.6.6 → 7.6.10 | newer list of public suffixes, which decides what sites share a password; one copy, not two |
| Channel | `@noble/ciphers`, `@noble/curves`, `@noble/hashes` | 2.4.0 → 2.5.0, 2.5.1, 2.5.1 | faster |
| Channel | `noise-handshake` | 4.2.0 → 4.2.1 | refuses a text shorter than its seal; talks to 4.2.0 in both directions |
| Channel | `b4a`, `bare-events` | 1.9.0 → 1.9.1, 2.9.2 → 2.10.3 | nothing |
| Channel | `fflate` | 0.8.3 → 0.8.4 | checks sizes; a hang is repaired |
| Channel | `sodium-native` | 5.2.0 → 5.2.2 | native; reports a failed call correctly |
| Page | `@pierre/diffs` | 1.1.22 → 1.7.3 | the parser takes its cache key in an options object; needs `shiki` in our `package.json`; the plus button in the gutter selects lines, which we switch off |
| Page | `@radix-ui/react-context-menu`, `@radix-ui/react-tooltip` | 2.3.7 → 2.5.1, 1.2.16 → 1.5.1 | a closed menu no longer takes the focus while it fades out |
| Page | `@tanstack/react-query` | 5.103.2 → 5.108.9 | fewer renders; also in the phone app |
| Page | `@tanstack/react-virtual` | 3.14.13 → 3.15.4 | repairs of the scroll position in long conversations |
| Page | `chart.js` | 4.5.1 → 4.6.3 | repairs of ticks and tooltips |
| Page | `posthog-js` | 1.434.13 → 1.467.3 | sends no new key; two new ad click ids are taken out |
| Page | `react-resizable-panels` | 4.13.3 → 4.27.7 | sizes are fractions of 1; saved layouts open with the same widths |
| Page | `react-rnd` | 10.5.3 → 10.5.6 | has its own drag code, `react-draggable` is gone |
| Page | `streamdown` | removed | it was off by default; the page shows markdown through `react-markdown` only (PAN-8474) |
| Page | `fast-xml-parser` | 5.7.3 → 5.12.1 | faster; repairs two findings |
| Page | `pdfjs-dist` | 6.4.299 → 6.5.438 | nothing: drawing in a worker stays off |
| Page | `sql.js` | 1.15.0 → 1.17.0 | exact large whole numbers |
| Desktop | `electron-builder` with its parts | 26.15.3 → 26.18.0 | small Mac icons are written in a new form |
| Desktop | `electron-updater` | 6.8.9 → 6.8.11 | refuses a stored update whose file name is missing or a path |
| Desktop | `@electron/notarize`, `@electron/rebuild` | 3.1.1 → 3.1.2, 4.2.0 → 4.2.1 | tries stapling again after a failure; nothing |

### What stays, and why

- `jszip` 3.10.1: a new person published 3.10.2, two of the three earlier maintainers are gone, and the change brings us nothing. The page gives this package archives from others.
- `@lydell/node-pty` 1.2.0-beta.15: beta.19 has new native files for each system and, on Linux, only a function without effect.
- `sharp` 0.35.5: Miniflare pins it. A newer one would be there twice.
- `electron-updater` 6.8.12: it has only the npm tag `v26`, not `latest`. Its repair is about credentials, which our updater does not send.
- `http_ece` 1.2.1: `web-push` 4 pins it, and a newer one would be there twice.
- Capacitor with its plugins, `js-yaml`, `posthog-node`, `@fontsource/*`: "later" in PAN-7806.
- `node-forge` 1.4.5, which repaired three findings of 2026-12-29 (PAN-7816): 1.5.0 repairs two more and is 7 days old on 2027-01-03 (PAN-7857). Four more came out later (PAN-8067); 1.5.0 repairs them too, and all six are listed until then.
- Every version that came out after 2026-12-21, such as Vite 8.4.6, `chart.js` 4.6.4, `react-resizable-panels` 4.28.2 or `sodium-native` 5.3.0: too young.
- What is still in `bun outdated --filter "*"` after that is a jump. PAN-7806 decides those.

## Command line, December 2026 (PAN-7812)

Major jumps of the packages behind the `pan` command line. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `chalk` | 5.6.2 → 6.0.1 | `FORCE_COLOR=1` and `=2` give exactly that color level (5.6.2 gave 3 in a true-color terminal); we set it nowhere |
| `ora` | 8.2.0 → 10.0.0 | writes the same bytes to a pipe; needs `chalk` 6 |
| `commander` | 12.1.0 → 15.1.0 | every command refuses an argument that it does not take (12 ignored it); in help texts only line breaks differ |
| `inquirer` | 9.3.8 → 14.3.2 | the `list` prompt is `select`; `@types/inquirer` is gone, the package brings its own types; we ask through `src/cli/prompt.ts`; published now by a GitHub release job of the project, with provenance |

## Server libraries, December 2026 (PAN-7813)

Major jumps of libraries that the dashboard server uses. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `@linear/sdk` | 29.0.0 and 70.0.0 → 104.3.0 | one copy instead of two, and `isomorphic-unfetch` and `unfetch` are gone: the dashboard server now asks Linear through the `fetch` of Node; no call of ours changes; `"DOM"` is named in `lib` of both type-check files, which only SDK 29 had brought in |
| `croner` | 10.0.1 → 11.2.0 | an hourly schedule can be made on the day before the spring change; a daily job in the skipped hour runs at 03:00, not 03:30; a `*` pattern also runs in the repeated hour; `?`, `*,1` and `SUN-SUN` mean what they say; some broken patterns are refused, and a stored one is switched off |
| `web-push`, `http_ece` | 3.6.7, 1.2.0 → 4.0.0, 1.2.1 | an ES module, imported as `import * as webpush`; pushes are encrypted, signed and sent as before; brings `https-proxy-agent` 9, `agent-base` 9 and the new package `proxy-agent-negotiate`, whose optional native peer `kerberos` is not installed |
| `es-module-lexer` | 2.3.2 → 3.0.6 | the three import checks read `specifier` and `type`, and skip a name that is only partly known; Vitest keeps its own 2.3.2 |
| `@typesafe-ai/sdk` | 0.6.0 → 0.7.0 | needs Node 22; token counts can be `null`, which we record as 0; we switch off its new zstd compression, so Jev gets the same bytes |

## AI SDKs, December 2026 (PAN-7814)

Major jumps of the libraries that call a model API. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `@anthropic-ai/sdk` | 0.96.0 → 1.24.0 | speaks API version `2026-10-21`, which refuses `temperature`, so memory extraction and prompt evals send none and older models such as Haiku 4.5 answer a little less evenly; the key goes out as `Authorization: Bearer`, and a rejected one reads "Invalid bearer token"; with both `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` set, only the key is sent |
| `ai`, `@ai-sdk/openai` | 6.0.291, 3.0.118 → 7.1.18, 4.0.143 | the schemas of the AutoPreso whiteboard tools are wrapped in `jsonSchema()`, so a spoken turn reaches the model again (it failed before any request with 6.x too); conversation search embeds as before; new packages serve the Vercel sign-in of the gateway, among them `execa` 5 through `@vercel/cli-exec` |

## Page: small parts, December 2026 (PAN-7815)

Major jumps of small libraries that the dashboard page uses. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `sonner` | 1.7.4 → 2.0.8 | repairs of dismissing, swiping and height changes of toasts; on the desktop a toast stands 24 px from the edge, not 32, its description is a little lighter, and a custom toast that is narrower than 356 px stands at the right edge |
| `lucide-react` | 0.400.0 → 1.95.0 | about 160 of our 300 icons are drawn a little differently; brand marks are gone, so the GitHub mark is our own `GitHubIcon`; published now by a GitHub release job of the project, with provenance |
| `entities` | 8.1.0 → 9.0.0 | nothing: notebooks and Office previews decode the same text, faster; one copy in the lock file, not two |
| `framer-motion` | 11.18.2 → 15.0.3 | the feed of God View uses the small entry (`LazyMotion`, `domAnimation`, `m`), so `vendor-motion` is smaller than before; the type-check now sees the real types; npm lists 2 maintainers, not about 50 |
| `react-grab` | 0.1.32 → 0.2.0 | Design Mode names components as before; the first element capture on a page loads its scripts and source maps again, and we wait 3 seconds at most; published now by a GitHub release job of the project, with provenance; brings `agent-install` 0.0.6, a new package of a personal account without provenance, which nothing of ours calls |
| `zustand` | 4.5.7 → 5.1.1 | also in the phone app; a selector that returns a new value on each call stops the screen, so the feed selector of God View keeps its last result; saved terminals and handoff notices are read as before; 4.5.7 stays in the lock file for `reactflow` and Excalidraw, which have stores of their own |

## Page: editors, December 2026 (PAN-7816)

The code editor and the message box of the dashboard page. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `monaco-editor` | 0.55.1 → 0.58.0 | a hover no longer loads remote images and shows an empty frame; menu lines are 24 px high, not 26; the find box stands 4 px lower; corners are rounder; import paths lose `esm/vs/`; the Context page imports the editor features itself, and `monaco-sizes.css` defines the sizes that only VS Code sets; after a right click Monaco 0.58 opens no hover until the next click, which `keepHoversAfterMenu` in `monaco-setup.ts` repairs; brings `@vscode/diff` 0.0.2-145, a new package of the same Microsoft account without provenance |
| `lexical`, `@lexical/react` | 0.41.0 → 0.54.0 | repairs, among them for input methods; `ComposerPromptEditor.tsx` now keeps the triple click inside one paragraph and names the role and tab stop of the locked box, because Lexical no longer does; the start files grow by about 27 KB compressed; published now by a GitHub release job of the project, with provenance; brings `@lexical/a11y`, `@lexical/code-core` and `@lexical/internal`, and takes out `@lexical/code`, `@lexical/offset`, `yjs`, `lib0`, `isomorphic.js`, `prismjs` and `react-error-boundary` |

## Page: office files, December 2026 (PAN-7817)

The engines that draw Word, PowerPoint and Excel files in the file viewer. Every version was at least 7 days old on 2026-12-29. The release notes stand in `packages/<name>/CHANGELOG.md` of `openooxml/betteroffice`; same npm maintainer, published by its GitHub release job with provenance, as before.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `@betteroffice/docx`, `@betteroffice/pptx`, `@betteroffice/xlsx` | 0.5.1 → 0.7.1 | equations in Word files are drawn; Excel shows conditional colors, and its columns follow the standard font of the workbook, so most are a little narrower; charts and rotated groups on slides are closer to PowerPoint; lines may move by a few pixels; three repairs of ours are needed with it: `word-document.ts` drops the script names we have no faces for and gives equal columns their own widths, and `spreadsheet.worker.ts` measures the pixels of a column |
| `@betteroffice/fonts`, `@betteroffice/fonts-cjk` | 0.4.0 → 0.6.0 | Arabic, Segoe UI and Aptos use other faces, and bold Calibri Light is bold; the faces are packed as `.zst`; the packed npm package of Overdeck grows by about 33 MB, mostly in parts of the Asian faces; `fonts.ts` switches the font server off; brings `@betteroffice/fonts-latin` 0.6.0, a new package of the same publisher that holds the Latin faces, always at the version of `fonts` |

## Lint, December 2026 (PAN-7818)

The linter of `src/` and the check of commit messages. The configuration of the linter moved from `.eslintrc.cjs` to `eslint.config.js`, with the same rules for each file. Every version was at least 7 days old on 2026-12-30.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `eslint` | 8.57.1 → 10.17.0 | it reads only `eslint.config.js` and has no `--ext`; the configuration names the file types itself; it needs Node `^20.19.0`, `^22.13.0` or 24 and newer; same publisher as before |
| `@typescript-eslint/parser` | 8.70.1 → 8.77.0 | nothing that we see: we use the parser only, and the range is `^` now, as for the plugin; published by its GitHub release job with provenance, as before |
| `@typescript-eslint/eslint-plugin` | 8.70.1 → 8.77.0 | nothing that we see: we use only `no-explicit-any` |
| `@commitlint/cli`, `@commitlint/config-conventional` | 20.5.3 → 21.3.0 | the hook accepts and refuses the same messages; it shows the message below `--- input ---`, and it reads `PAN-123:` as a type, so for such a header it names `type-enum`, `type-case` and, with a capital after it, `subject-case` where it named `type-empty` and `subject-empty`; it needs Node 22.12 or newer; same publisher as before |

A workspace from before this change can stop its lint with `Invalid option '--ext'`: its `package.json` still passes the flag, and its ESLint 8 finds the `eslint.config.js` of the primary checkout in a folder above. `pan sync-main <ID>` repairs it, also before `bun install`.

## TypeScript, December 2026 (PAN-7819)

The compiler, the types of Node and the tools that read them. Every version was at least 7 days old on 2026-12-29.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `@types/node` | 20.19.43 and 22.20.4 → 22.20.8 | the types are those of the Node we run; all type checks report what they reported before; one copy of major 22 in the lock file and none of 20 (the copies of 18 and 24 belong to other packages) |
| `typescript` | 5.9.3 → 6.0.3 | `types` is empty unless a `tsconfig.json` names it; `baseUrl` and `moduleResolution: "Node"` are errors; file names beside a `tsconfig.json` need `--ignoreConfig` (TS5112); the check for always-nullish expressions is stricter (TS2871) and wrong in one place of ours; the phone app may only send bytes over a WebSocket whose buffer type is known; the built JavaScript is the same; `madge` keeps a copy of 5.9.3, which three packages below it demand |
| `@effect/language-service` | 0.84.2 → 0.87.5 | the new rule `lazyPromiseInEffectSync` found one place, in a test fixture; messages are worded differently; `missedPipeableOpportunity` and `runEffectInsideEffect` look at more calls; the patch refuses TypeScript 7 and points to `@effect/tsgo` |
| `typedoc` | 0.25.13 → 0.28.20 | supports TypeScript 5.0 to 6.0; is an ES module; renders Markdown with `markdown-it`, not `marked`; none of the removed options is in our `typedoc.json` |

## Build and test tools, December 2026 (PAN-7820)

The bundler, the React Compiler and the test matchers. Every version was at least 7 days old on 2026-12-30.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `tsdown` | 0.21.10 → 0.23.11 | the build of the CLI, the server, the hooks and the desktop main process needs Node 22.18; `rolldown` 1.0.0-rc.17 is gone, so tsdown and Vite share Rolldown 1.5.1; `unrun` and its override are gone; chunk names end in 8 hex characters and need `hash: 'content'` ([BUILD.md](BUILD.md#chunk-names-follow-the-content)); the path comment in `dist` is `// node_modules/…`, not `//#region node_modules/…`; new: the parser `yuku` with native files, which only writes type declarations and does not ship |
| `@testing-library/jest-dom` | 6.10.0 → 7.0.1 | 6.10.0 was withdrawn: it was a breaking release with a minor number, and 7.0.0 is the same code with the right one; `@testing-library/dom` is a required peer, which we name already; 7.0.1 names `vitest` as an optional peer; 8 needs Vitest 5 |
| `oxc-transform-react` | 0.152.0 → 0.163.0 | the React Compiler that `vite build` and Vitest run; it now compiles more (10 baseline rows went down) and reports a wrong dependency list of `useMemo` or `useCallback` as a skip, which six files needed a repair for ([DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md#react-compiler-pan-4561)); it also caches more calls, so a call that reads the clock or module state needs that input as an argument (`useRenderClock`, one object per visit in `AwayLine`), and it reads a called method such as `refs?.branches.map` as a dependency on every render, so a missing `branches` throws where the old cache skipped the line |
| `@vitejs/plugin-react` | 6.3.1 → 6.4.0 | needed for the compiler: 6.3.1 accepts `oxc-transform-react` only below 0.157; the other change in 6.4.0 is an option we do not use |

### What stays, and why

- `tsdown` 0.23.12 and newer: it wants Rolldown 1.6, and Vite 8.4.5 wants `~1.5.1`, so the lock file would hold two.
- `oxc-transform-react` 0.164.0: its release notes change the code the compiler writes (captured closures, `use()` in callbacks), so it needs its own comparison of the pages.

`@vitejs/plugin-react` limits the version of `oxc-transform-react` through its peer range (6.4.0: `>=0.152.0 <0.165.0`). Read that range before you raise the compiler, and raise the two together when the new version is outside it.

## Effect 4.2.2 and Vitest 5, December 2026 (PAN-4551)

One change, because `@effect/vitest` 4.2.2 needs Vitest 5 and the version before it refuses Vitest 5.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `effect`, `@effect/platform-node`, `@effect/platform-node-shared`, `@effect/platform-bun`, `@effect/sql-sqlite-bun`, `@effect/vitest` | 4.0.0-beta.73 → 4.2.2 | `effect/unstable/x` is `effect/x`; several names changed; sockets have a reader and a writer; RPC request ids may be numbers (see "RPC between versions" in [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)); `effect` has no dependencies any more; `schickling` is no longer a maintainer, and GitHub publishes with provenance |
| `vitest`, `@vitest/coverage-v8` | 4.1.11 → 5.1.2 | two new defaults that we switch off ([TESTING.md](TESTING.md), "Vitest settings"); `bench` comes from the test context |
| `vite` | new in the root, `apps/desktop`, `packages/pi-extension`, `packages/ohmypi-extension` | Vitest 5 has it as a required peer and does not bring it; the same version as before |
| `redis` | new, 6.4.0, root only, development | the required peer of `@effect/platform-node`; never in `dist` ([BUILD.md](BUILD.md)) |

All `effect` packages have one exact version, and `npm run lint:effect` checks it. Raise them together. Vitest and
`@vitest/coverage-v8` also need exactly the same version.

## PostHog's command line tool, December 2026 (PAN-7822)

PostHog retired the tool that uploaded our source maps. `pan release sourcemaps` now uploads with `hog` ([reference/posthog-agents.mdx](../reference/posthog-agents.mdx)).

| Package | What changed for us |
| --- | --- |
| `@posthog/cli` 0.8.4 to `hog` 1.3.4 | The release runs `hog error-tracking inject` and `upload` with `--release-mode symbol-set`, which is what the old tool did; the default, `event`, writes a release ID into each script. The key is `HOG_PERSONAL_API_KEY` (scope `error_tracking:write`), the project is `HOG_PROJECT_ID`, and nothing is uploaded without these two repository secrets. Same publisher, new package name: eight native packages `@posthog/hog-*`, no install script, about 240 MB in `node_modules` on Linux. |

## Electron, December 2026 (PAN-7821)

The runtime of the desktop app. The version is the newest 45.x that was 7 days old on 2026-12-30.

| Package | From → to | What changes for us |
| --- | --- | --- |
| `electron` | 43.8.13 → 45.8.2 | Chrome 156, not 150; Node 24.24, module ABI 150; the app needs macOS 13 or newer; screen capture arrives as `display-capture`, not `media`, and the desktop refuses it ([BROWSER-ARCHITECTURE.md](BROWSER-ARCHITECTURE.md#captures-p16)); `zoomMode: "isolated"` works, so zooming one tab leaves the other ports of its host alone; `safeStorage` prints deprecation lines; `libEGL` and `libGLESv2` are no longer shipped |

45.8.3 (published 2026-12-30) takes seven changes from Chromium, among them repairs of memory-safety faults that no advisory names ([electron/electron#56479](https://github.com/electron/electron/pull/56479)). It was not 7 days old when this was written. Take it from 2027-01-06.

Electron 46, the next step, changes three things that we use:

- The synchronous `safeStorage` is removed (`apps/desktop/src/machine-store.ts`). The asynchronous form writes another format, so try it on macOS and Windows with a saved machine token first.
- The pictures of `capturePage` are scaled (`apps/desktop/src/browser/pip-window.ts`).
- Support for Electron 45 is planned to end on 2027-04-27.

## Taken out, December 2026

No file of ours imported these packages (PAN-7811). 46 packages that only they needed went with them.

| Package | Declared in | Why it went |
| --- | --- | --- |
| `conf` | `package.json`, `apps/desktop/package.json` | nothing imported it |
| `execa` | `package.json` | only test mocks named it; we run processes with `node:child_process` |
| `react-chartjs-2` | `src/dashboard/frontend/package.json` | the charts use `chart.js` directly |
| `ssh2` | `src/dashboard/server/package.json` (optional), `deps.neverBundle` of the server build | nothing imported it |
| `autoevals` | `package.json` (development) | no eval used it |

