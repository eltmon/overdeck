# Stack

- **Language:** TypeScript (strict), ESM throughout.
- **Runtime:** Node.js 22 for everything that ships (CLI, dashboard server,
  PTY supervisor). Bun is the *package manager / dev scratchpad* only
  (`bun install`; root plus 20 bun workspaces: `packages/{contracts,effect-acp,
  anywhere-channel,moonshine-linux-x64,qwen-tts-linux-x64,pi-extension,ohmypi-extension,okf,timelapse,xbrief}`,
  `src/dashboard/server`, `src/dashboard/frontend`, `apps/desktop`, `apps/mobile`,
  `services/{account,share,connect,mcp-relay,links,vault}`).
- **Build:** tsdown (rolldown) for CLI / server / contracts (`tsdown.config.ts`
  at root, `src/dashboard/server/`, `packages/contracts/`, `scripts/`); Vite for
  the frontend. `npm run build` builds all.
- **Server:** Effect 4.2.2 HTTP + Effect RPC over WebSocket (`/ws/rpc`); raw `ws`
  + `@lydell/node-pty` for tmux terminal streaming (`/ws/terminal`); Herdr
  terminals stream through `herdr terminal session observe|control` NDJSON
  (`src/lib/terminal-backends/herdr-stream.ts`, base64 bytes decoded as UTF-8). SQLite for event store / deacon state.
- **Frontend:** React 19 compiled by the oxc React Compiler (`reactCompiler.ts`), Zustand (shared reducers from `@overdeck/contracts`),
  TanStack Query for REST reads and mutations, Tailwind 3 utilities with the container-queries plugin,
  CSS modules for the denser views (`command-deck.module.css`, `stage.module.css`), lucide-react
  icons (being replaced by brand SVGs for providers/harnesses).
- **Desktop app:** `apps/desktop` — Electron 43.8.13 (exact pin; embeds Node 24, ABI 148), main and
  preload bundled to CJS by tsdown, packaged by electron-builder
  (`dist:linux|mac|win`; Linux AppImage x64, mac arm64 dmg, win NSIS).
  `prepare-server-resources.mjs` stages the embedded server, installs the
  externals it finds by scanning the chunk graph, and load-checks node-pty's
  Node-API prebuild under Electron (no ABI rebuild); macOS notarization runs in the `afterSign`
  hook `scripts/notarize.cjs` with `mac.notarize: false`. See `docs/BUILD.md`.
- **Phone app:** `apps/mobile` — Capacitor 8 (iOS SPM project, Android
  Gradle 8.14 / JDK 21), a Vite build of the frontend's `/m` screens. See
  `apps/mobile/README.md`.
- **CLI:** commander (`src/cli/index.ts`), self-documenting `--help`.
- **Dependency bundling:** the root tsdown build keeps root `dependencies`
  external (`lint:dist-externals` fails a bare import that is not declared);
  the server tsdown build bundles everything not in
  `src/dashboard/server/package.json`. The only cron library is `croner`
  (pinned `11.2.0`, PAN-4640), always constructed `paused: true`.
- **Tests:** Vitest 5 (`npm test` = root + frontend projects). Fake timers
  mandatory for delay-based logic. Playwright MCP for browser UAT.
  Browser specs (Vite + Chromium) are `tests/e2e/browser/*.slow.test.ts`, run by
  `npm run test:e2e:browser` in the `test-browser` CI job; the test shards install no browser.
- **Evals:** Evalite (`npm run eval` = `cd evals && evalite .`), not in CI. Anthropic models can run through the `claude` CLI on a subscription with `OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli` (`evals/lib/claude-cli.ts`).
  Live-model evals call `runPromptScenario` in `evals/lib/prompt-harness.ts` and
  need `OVERDECK_EVAL_MODEL` (no fallback); `typecheck:evals` covers `evals/**`.
  Unit tests for eval helpers live in `tests/unit/evals/`. The model-placement
  suites append per-case records to gitignored `evals/results/`, and
  `npx tsx evals/report.ts` prints the cross-run placement table.
- **Lint:** `npm run lint` is ESLint plus ~20 chained shell guards in `scripts/`
  (skill/CLI drift, state doors, prompt trailers, file size, circular deps,
  ratchet audit, …). `npm run typecheck` chains root + hooks + evals + the two
  dashboard halves, where server and frontend are shrink-only ratchets
  (`scripts/lint-dashboard-types.sh`, `scripts/lint-frontend-types.sh`) — note
  those two ratchets live in the **typecheck** chain, not the lint chain.
  It takes one gate admission for the whole chain (`scripts/gate-admitted.mjs` →
  `typecheck:lanes`, PAN-5617); each lane run alone admits itself.
  `packages/effect-acp` is checked by the root `typecheck:acp` lane and `packages/contracts`
  by `typecheck:contracts` (package source). The dashboard server's typecheck resolves
  `@overdeck/contracts` to `packages/contracts/dist/`, so run `npm run build:contracts`
  first after a contracts change; Vitest and the frontend alias the source.
- **Agent substrate:** Herdr terminal backend by default (strict — no silent
  tmux fallback); tmux on a dedicated `overdeck` socket (`tmux -L overdeck`)
  only with `terminal.backend: tmux`; per-agent state under `~/.overdeck/agents/`;
  harnesses: claude-code, ohmypi, codex, acp, kimi-code, opencode (via ACP),
  muse, prime-agent, grok (Grok Build via ACP) and antigravity (Antigravity CLI via ACP), with persistent transports.
- **Issue tracking:** GitHub Issues (`PAN-<n>` = `#<n>` on eltmon/overdeck);
  xBRIEF v0.8 specs and task state live under `.pan/` in the project repo and are exposed through `pan task`.
- **Optional judgment model:** TypeSafe Jev via `@typesafe-ai/sdk`, wrapped by
  `src/lib/jev/` (`assess()` never throws; gated per background-AI toggle, off
  by default; model only from `jev.model`). Questions and thresholds live in
  `src/lib/jev/questions.ts`. Route/model/timeout are editable in Settings →
  Background AI through the path-scoped `jev:` write door
  (`src/lib/jev/settings.ts`, `GET`/`PUT /api/jev/settings`); every real
  request also appends to the usage log read by `GET /api/jev/usage`
  (`src/lib/jev/usage-log.ts`). See `configuration/jev.mdx`.
- **Config:** YAML at `~/.overdeck/` (settings, projects.yaml), normalized by
  `src/lib/config-yaml.ts`; Mintlify docs in `configuration/*.mdx` +
  `reference/*.mdx`.

- **Hosted services:** `services/account/` is a Cloudflare Worker on D1 (Web APIs
  only, no `node:` imports; `cloudflare:workers` imported only in its `index.ts`).
  wrangler and Miniflare are dev-only devDependencies of that workspace (local
  `wrangler dev --local`, `--dry-run` bundles, real-workerd tests); deploying is
  an agent's job, only after the operator's yes for that rollout. See `docs/ACCOUNT-SERVICE.md`. `services/connect/` (PAN-2356, the
  overdeck.ai directory, relay credentials and webhook inbox) follows the same rules
  with one SQLite Durable Object per account and pure-JS `@noble/*` sealing; see
  `docs/CONNECT-SERVICE.md`. `services/share/` (PAN-658 Shared Sessions) follows them
  too: one SQLite `ShareRoom` Durable Object per room for the lobby, SDP/ICE relay and
  Realtime TURN credentials; see `docs/SHARED-SESSIONS.md`. `services/vault/` (PAN-4297, the hosted
  Session Vault, not deployed yet) keeps the encrypted refs in one SQLite Durable Object per account and the
  objects in R2; see `docs/VAULT-SERVICE.md`. The machine side adds `werift` (WebRTC, bundled) and
  `sodium-native` (sealed-box open) as root dependencies.

<!-- last-verified: 2026-11-04 -->
