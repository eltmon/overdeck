# Conventions

## Process / git
- Feature work happens in git worktrees `workspaces/feature-<issue-lowercase>/` on
  branch `feature/<issue-lowercase>`. Never `git checkout` inside a workspace; never
  `git stash` (commit, discard, or surface instead).
- Conventional-commit subjects, lower-case start, ≤100 chars.
- Quality gates: per item, only `npx vitest run <touched test files>`, in the background (frontend tests only from `src/dashboard/frontend`, as `npx vitest run --configLoader runner src/…`: the root config excludes them and reports "No test files found"); once before `pan done`, `npm run lint:changed` and `npm run typecheck` (full `npm run lint` optional — CI's required check runs it). `pan done` itself runs `npm run test:related`, so run by name only the touched tests it leaves out (tests that read a changed file instead of importing it, Playwright specs, `*.slow.test.ts`), and run that command yourself before `pan review request` (PAN-7337). Never run the full `npm test` on the host; CI runs it against the PR head (PAN-3965); `pan done` then runs the matching rows of `scripts/contract-gates.json` (PAN-6299).
- `bun install` per worktree (never symlink node_modules); rebuild
  `packages/contracts` if touched.

## Code rules (enforced by review, some by CI)
- **Async tmux primitives only** — new tmux interactions use `*Async`/Effect
  variants in `src/lib/tmux.ts`; never add sync callers. Message delivery =
  load-buffer + paste-buffer + 300ms + `C-m`.
- **No `execSync` in dashboard-server-reachable code** — use promisified `exec`
  or `spawn`; sleep via `await new Promise(r => setTimeout(r, ms))` (PAN-70).
- **Fake timers for any retry/backoff/delay test** — `vi.useFakeTimers()` +
  `vi.advanceTimersByTimeAsync()`; never real waits, never `maxForks: 1` masking.
  The inverse also holds: advancing the fake clock never waits for real I/O, so a
  test whose subject does real I/O after a faked timer fires must await that work's
  real completion, and teardown that races real work against a faked budget timer
  must advance the clock (`docs/TESTING.md`).
- **Skills ↔ CLI lockstep** — changing a `pan <verb>` flag or help string requires
  updating `sync-sources/skills/pan-<verb>/SKILL.md` in the same commit; `scripts/lint-skills.sh`
  (in `npm run lint`) fails CI on drift.
- **Dashboard = Node 22 from `dist/`** — `npm run build` before restarting it;
  never Bun, never tsx (node-pty addon + circular ESM).
- Do not weaken `canUseHarness` (ToS gate) or the `in-flight-guard` test
  (postMergeLifecycle idempotency).
- **Money is formatted only through `@overdeck/contracts`** — `formatMoney` is
  the core; the frontend uses `formatCost`/`formatPrice`/`<Money>`, the CLI uses
  `formatDisplayCost`, and logged/persisted/agent-sent strings use `formatUsd`.
  ESLint rejects ad-hoc patterns such as `` `$${x}` `` (PAN-6010).

## Frontend
- Follow `pan-style-guide`: no pill badges, no decorative color, muted status
  text; existing icon size classes (`.pickerProviderIcon` 14px, `.agentLogo` etc.).
- State via Zustand with shared reducers from `@overdeck/contracts`; data over
  `/ws/rpc` (Effect RPC) — terminals over raw `/ws/terminal`.
- Inline SVG icons use `currentColor` + a color map (see
  `components/chat/ProviderIcons.tsx` for the existing pattern).
- Dialogs opened from a menu use a zustand store plus a host mounted in
  `main.tsx` (`LinkPullRequestDialogHost`, `ContinueOnDeviceDialogHost`), so the dialog outlives
  the menu.
- No new manual memo (`useMemo`, `useCallback`, `memo`): the React Compiler memoizes.
  Three shrink-only ratchets guard it: `scripts/react-compiler-skip-baseline.txt`
  (checked by `src/__tests__/reactCompilerCoverage.test.ts`), `scripts/manual-memo-baseline.txt`
  (`npm run lint:manual-memo`) and `eslint-react-compiler-allowlist.json`. See
  `docs/DASHBOARD-ARCHITECTURE.md` "React Compiler (PAN-4561)".
- Outside `eslint-react-compiler-allowlist.json`, a `useState` setter inside `useEffect` fails
  `react-hooks/set-state-in-effect`. Reset or derive state during render under a condition
  ("storing information from previous renders"); an unconditional setter in render fails too.
- `npm run lint:circular` (madge) counts type-only and dynamic `import()` imports. `lib/agentConversation.ts` reaches
  `lib/store.ts` through a type import of `ConversationList.tsx`, so the store must not import it.
- `components/shared/Tooltip.tsx` is Radix: it throws without a `TooltipProvider`, and none is
  mounted app-wide, so each use wraps its own `<TooltipProvider delayDuration={300}>` (see `ViewerChrome.tsx`).
- Every centered modal dialog renders through `components/shared/Modal.tsx`, fields styled by
  `components/shared/ModalForm.module.css` (PAN-4756); popovers, palettes, drawers and full-screen
  viewers do not.

## Planning artifacts (xBRIEF v0.8, PAN-1124; relocated under `.pan/` by PAN-3917)
- PRD drafts: `<planHome>/.pan/drafts/<issue>.md` (human-mutable narrative), committed on the feature branch.
- Spec: `<planHome>/.pan/specs/<date>-<ISSUE>-<slug>.xbrief.json` — immutable after planning except `plan.status`.
- Project continue state: `<planHome>/.pan/continues/<ISSUE>.xbrief.json` (uppercase id, e.g. `PAN-123.xbrief.json`; written by `pan task`). Its `items` map is the only home for item status and claims; `pan task claim` writes `in_progress`.
- Workspace continue state: `<workspace>/.overdeck/continue.json` (gitignored): decisions, hazards, git state and `tierOverrides` (read by `readTierOverrides`, `src/lib/xbrief/io.ts`); never item status, never the spec.
- xBRIEF v0.6+ nests acceptance criteria under `items`; v0.5 used `subItems`. Read both through `subItemsOf()` (`src/lib/xbrief/types.ts`); the frontend has no shared import and inlines `item.items ?? item.subItems ?? []`.
- Legacy `${OVERDECK_HOME}/state/<project>/…` and the `overdeck-state` branch are retired (branch archived, never delete it).
- Agent transcripts: `sessions.json` under `~/.overdeck/agents/<id>/` is the append-only session index; `session.id` is gone (PAN-3950). One async resolver, `src/lib/agents/transcript-resolver.ts`, interprets agent directories; per-harness path formulas live only in `src/lib/runtimes/*`. Conversation search: `chunks.session_id` is `sessionIdFromPath(path)`, a function of the transcript path alone: the JSONL basename, or the folder that differs for harnesses that give every transcript the same file name (PAN-2649); subagent chunks carry `parent_session_id`; palette hits on unregistered UUIDs are read-only via the exact-UUID fallback in `conversation-reads.ts` (PAN-3982).

## Testing
- Vitest, unit tests under `tests/unit/**` mirroring `src/`, plus co-located
  `__tests__/` in some lib dirs (e.g. `src/lib/cloister/__tests__/`).
- Frontend tests co-located under `components/**/__tests__/`, `lib/__tests__/`, or beside the
  source file (e.g. `lib/simple/*.test.tsx`, `chat/messagesTimeline/messageRows.test.tsx`). CI
  runs every frontend test file except those in `scripts/frontend-test-exclusions.txt` (run by
  `npm run test:frontend`), so a new test needs no entry anywhere.
- Tests that run the real `createWorkspace` (`src/lib/workspace-manager/create.ts`) or
  `rebuildWorkspaceStack` (`src/lib/workspace/rebuild-stack.ts`) must mock `checkDiskFloor` and
  `reserveDiskFloor` in `src/lib/disk-floor.js` and `estimateWorkspaceDiskCost` in
  `src/lib/workspace/disk-cost.js` (as well as `util.promisify` for `createWorkspace`): the floor
  reads the temp dir's real free space with `statfs`, CI runners sometimes have less (PAN-4723),
  and the estimator runs real `git` and `docker` (PAN-4961).
- Issue actions: every menu/overflow surface renders from `ISSUE_ACTIONS`
  (`src/dashboard/frontend/src/lib/issueActions.ts`) via `useIssueActions`; removing a key needs a
  `RETIREMENT_AUDIT` row in `issueActions.parity.test.tsx`.
- Frontend Vitest resolves `*.module.css` keys to stable hashed names (`_conversationItem_10de07`),
  even for keys the stylesheet lacks: import `styles` and assert `toHaveClass(styles.x)`, but prove
  a rule exists by grep, not by a test. A mutation test that needs `invalidateQueries` to wait must
  mount a `useQuery` observer on that key; with no observer it resolves at once.
- A `document` key listener that must be live as soon as its UI renders goes in `useLayoutEffect`:
  a render caused by a fetch flushes `useEffect` after paint, and RTL's `findBy*` can return in
  that gap, so a key fired next is dropped (PAN-5722).
- Playwright `getByRole(..., { name })` is a case-insensitive substring match (testing-library's is
  whole-string): use `exact: true` for short names like `Yes`, and build e2e fixture timestamps
  from `Date.now()` (PAN-4757).
- Playwright's headless Chromium launches with `--hide-scrollbars`, so scrollbars take 0 px. A spec
  whose behavior depends on scrollbar width (layout loops, overflow) passes
  `launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] }` (15 px then) or it passes on broken code (PAN-6718).
- Browser specs (Vite dev server and/or Chromium) live at
  `tests/e2e/browser/<name>.slow.test.ts` and run serially in the `test-browser` CI job, never in
  the default shards (PAN-4733). A fresh-context `page.goto` costs ~5–7 s on a loaded CI runner, so
  give each route its own `it` and keep an `it` to ≤3 page loads within its 45 s budget (PAN-4767).
  Each harness passes a private `cacheDir` and the `pdfjs-dist-assets`
  alias from `tests/e2e/fixtures/vite-harness.ts`; a shared `node_modules/.vite` lets one spec's
  optimizer commit replace another's deps (PAN-5298). A harness that runs Tailwind passes
  `harnessTailwindConfig` (absolute content globs); the frontend config's cwd-relative globs scan
  the whole repo `src/` from the repo root (PAN-6532).
- Every Playwright spec under `src/dashboard/frontend/tests/` runs in CI (`npm run test:playwright`
  → `src/dashboard/frontend/scripts/run-playwright-ci.mjs`) unless its first line is `// playwright-ci: exclude <reason>`;
  adding a spec edits no shared file (PAN-6567). To put issues/agents in the store there, seed
  `localStorage['pan-snapshot-cache-v1']` with `addInitScript` and close `/ws/rpc`
  (`pan-4523-river-bands.spec.ts`); never add a production store hook. A spec that closes
  `/ws/rpc` and needs no store data calls `seedEmptySnapshot` (`tests/fixtures/snapshot-cache.ts`,
  PAN-7049). Proxy handlers use
  `fetchForRoute`/`closeContextQuietly` (`tests/fixtures/route-teardown.ts`), never raw
  `route.fetch()` (PAN-6626).
- An e2e step that depends on async work waits on a ready signal, never a fixed delay or a longer
  timeout. `page.waitForRequest/Response` inherit the 10 s `actionTimeout`; `nextResponse`
  (`tests/fixtures/next-response.ts`) waits on `Request.response()`, bounded only by the test, and
  takes an `accept` predicate for polls (PAN-7016). `nextLoadResponse` (same file) covers a `goto`
  or `reload`, `createEventLog`/`recordFrames` (`tests/fixtures/event-log.ts`) cover events and
  WebSocket frames, and `boxesInOneFrame` (`tests/fixtures/one-frame-boxes.ts`) covers geometry:
  with `/ws/rpc` closed, a 35 px banner mounts 3 s after load (PAN-7031).

- Wall-clock tests (real child-process sleeps or deadlines) go in `<name>.slow.test.ts`;
  `vitest.config.ts` excludes them unless `VITEST_INCLUDE_SLOW=1`, and CI runs only the slow files
  a workflow step names (`docs/TESTING.md`, PAN-5117).
- No wall-clock budgets in root-suite tests: `vi.waitFor`/`expect.poll`/deadline loops are
  ratcheted by `npm run lint:test-wall-clock` (baseline `scripts/test-wall-clock-baseline.txt`);
  use `eventually()` from `tests/helpers/eventually.ts` or fake timers (`docs/TESTING.md`,
  PAN-6580). CI shards publish per-test timeout headroom in the job summary.
- No turn-count waits in root-suite tests: a loop that waits for a condition at most N turns is
  refused by `npm run lint:test-turn-count`; use `eventually()` (with `advanceFakeTimers: false`
  to keep a fake clock still), or mark a fake-clock-only loop `// turn-count-ok: <reason>`
  (`docs/TESTING.md`, PAN-6939).
- Issue IDs are `LETTERS-NUMBER`: `parseIssueId` (`src/lib/issue-id.ts`) and dozens of path/session regexes assume a letters-only prefix, so project issue prefixes must be letters only; use `issue_pattern` for other ID shapes (PAN-4860). Rally ids (`US100`) have no dash and work in the whole pipeline (#6605). A regex that reads an issue id from a branch, folder, session or file name takes its Rally part from `src/lib/issue-id-pattern.ts` (`RALLY_ID`, or `RALLY_ID_LOWER` when the regex has no `i` flag) and puts it first in the id group: `` new RegExp(`^feature-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i') ``. Never add an `i` flag for it, and never look for Rally ids in free text.
- Spawn budgets: `tests/helpers/spawn-budget.ts` counts and denies host-tool spawns at the real
  `node:child_process` boundary. Install it in `vi.hoisted`, before the subject is imported, never
  `vi.mock` `child_process` in the same file, and `restore()` in `afterAll` (`docs/TESTING.md`,
  PAN-5176).
- Bare-host CI: `scripts/bare-host-smoke.sh` runs in the `bare-host-linux`, `bare-host-macos`,
  `bare-host-macos-known-bad` and `bare-host-linux-spawner-canary` jobs (`ci.yml`) and gates the
  release (`release.yml` `bare-host-macos`); macOS asserts the single-window traced spawn cost,
  Linux the min-of-5 PID net `min(idle) - min(baseline)` (windows 2 and 4 are structurally
  elevated; windows 3 and 5 carry the dashboard's ~30-ID steady idle cost, so nets are bimodal
  3-17 / 22-31; Linux budget 50 by the PAN-5836 rule, macOS 30, PAN-5176, PAN-5361).
- Root `setupFiles` (`vitest.config.ts`) run in order: `tests/setup/overdeck-home.ts`,
  `tests/setup/no-real-home-writes.ts`, `tests/setup/no-worker-signals.ts`,
  `tests/setup/no-live-dashboard.ts`, `tests/setup.ts`; the home and signal guards throw
  `[test-guard]` errors (PAN-4925), and the dashboard guard refuses connections to the ports 3011 and
  3012 of this computer as if nothing listened there (PAN-7409). `no-worker-signals.ts` also refuses a
  signal to a sibling Vitest worker on Linux, found via `/proc/<pid>/stat` (PAN-6932). CI (and any
  local run with `CI` or `OVERDECK_TEST_HEADROOM` set) also loads the `unfinished-files` reporter
  (`tests/reporters/unfinished-files.ts`), which names every test file whose worker died without
  reporting a result and, when Node's `child_process` diagnostics channel caught it, that worker's
  exit code and signal (`docs/TESTING.md`, "Signals and fixture PIDs").
- Phone-app (`apps/mobile`) acceptance evidence goes in one file per issue,
  `apps/mobile/acceptance/PAN-<n>.md`, never a new section in `apps/mobile/ACCEPTANCE.md`;
  union cannot merge sectioned markdown safely (PAN-5054).
- A new HTTP route needs a `no-loss-matrix.ts` row (the scanner in
  `tests/unit/lib/overdeck/no-loss-matrix.test.ts` reads every route source file under
  `src/dashboard/server/routes/`, nested modules included, skipping `__tests__/` and `*.test.ts`);
  a new `route-scopes.ts` row also needs its path in
  `TELEMETRY_PROPERTY_DOMAINS.client_route` (`packages/contracts/src/telemetry.ts`) and then
  `npx tsx scripts/generate-telemetry-docs.ts` (it writes `docs/TELEMETRY.md`), or
  `route-scopes.test.ts` / `telemetry-docs.test.ts` fail. A new non-GET
  `route-scopes.ts` row with scope `operate` or `tell` also needs a class in `ISOLATED_ROUTE_CLASS`
  (`__tests__/isolated-agent-fence.test.ts`) and, when a machine token reaches it,
  `LINK_AGENT_ROUTE_CLASS` (`__tests__/link-fence.test.ts`); a route outside `/api` and `/events`
  needs an `UNGATED_ROUTE_POLICIES` entry (`route-auth-policy.ts`).
- Changelog entries go in one file per issue, `changelog.d/<issue>.md`, never in `changelog.mdx`;
  `pan release stable` folds them and `lint:docs` rejects an Upcoming block (PAN-5137).
- Frontend typecheck skips tests: `src/dashboard/frontend/tsconfig.json` excludes `src/**/*.test.*` and
  `src/**/__tests__/**`, and Vitest does not typecheck, so a fixture or mock that keeps a removed
  field still passes; prove removals in test files with a grep. `scripts/lint-file-size.sh` checks
  only files above 1000 lines, so a "must not grow" rule for a smaller file needs its own `wc -l`
  check (PAN-5131).

<!-- last-verified: 2026-11-03 -->
