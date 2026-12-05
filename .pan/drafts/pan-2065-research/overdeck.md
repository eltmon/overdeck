# What Overdeck already has for AI costs, token usage, plan limits and spend

Checked at commit `32bef5a4f85`. All paths below are relative to `/home/eltmon/Projects/overdeck/` (FE = `src/dashboard/frontend/src`, SRV = `src/dashboard/server`). I ignored the copies under `workspaces/`.

## Key findings

1. **Live 5-hour and weekly usage percentages are already collected, but almost nobody sees them.** `src/lib/cliproxy-pool.ts` calls `https://api.anthropic.com/api/oauth/usage` (reading `five_hour`/`seven_day`, `utilization`, `resets_at`) and `https://chatgpt.com/backend-api/wham/usage` (reading Codex `primary_window`/`secondary_window`, `used_percent`, `reset_at`, `limit_reached`). The limits:
   - It only covers accounts held in CLIProxy's account pool.
   - The data lives in server memory only, is served over plain REST, and its types are not in the contracts package or the read-model.
   - The only screen that shows it is a panel in Settings → Providers.
2. **Per-conversation context-window fill already exists** (`ContextWindowMeter`, the `ContextUsage` schema). That is not a gap.
3. **Every dollar figure is tokens priced at list API rates.** Nothing models what a subscription plan actually costs (`features/costs.mdx`, section "API prices, not your plan bill").
4. **Usage-limit detection is Claude Code only.** It reads the pane menu and transcript records, and it only reacts after a limit has been hit. Nothing measures how close an account is to its limit.

---

## 1. Frontend surfaces

| Surface | File | What it shows | Where it is mounted | Data source |
|---|---|---|---|---|
| **CostsPage** | FE/components/CostsPage.tsx | "Cost Tracking", tabs Issues / Experiments / Machines. Issues tab: total, event count, budget warning and over-budget cards (the last two always show 0, issue #5562), a 30-day Chart.js trend, per-issue list and detail. | FE/App/AppRoutes.tsx:244 (`activeTab === 'costs'`). Nav item in FE/components/frame/navGroups.ts:49 (Observability). **Hidden unless Experimental features is on** (FE/lib/experimentalFeatures.ts:12). | REST: `/api/costs/by-issue`, `/api/costs/trends`, `/api/costs/issue/:id`, `/api/costs/experiments` |
| **FleetUsagePanel** | FE/components/costs/FleetUsagePanel.tsx | Spend per machine for today, week and month, plus an All machines row with duplicates removed | CostsPage, Machines tab (line 721) | `GET /api/fleet/usage` via react-query, refetched every 60 s |
| **CostBreakdownModal** | FE/components/CostBreakdownModal.tsx | One issue's cost split by model and by stage | FE/components/KanbanBoard/cards/KanbanCards.tsx:832 (card cost badge) | `GET /api/costs/issue/:id` |
| **CostsTab** | FE/components/CommandDeck/ZoneCOverviewTabs/CostsTab.tsx | Tables by stage and by model with token counts | FE/components/issue-detail/IssueDrawerDetails.tsx:283; FE/components/Stage/cockpit/IssueDigTabs.tsx:87 | `useIssueCostsQuery`, which calls `/api/issues/:id/costs` (queries.ts:210), plus `useIssueCostStream` (FE/hooks/useCostStream.ts, polls `/api/costs/stream` every 5 s) |
| **CostCard** | FE/components/Stage/cockpit/CostCard.tsx | Cockpit cost bars by model and stage, token split | FE/components/Stage/cockpit/IssueCockpitBody.tsx:35 | `useIssueCostsQuery`, which calls `/api/issues/:id/costs` |
| **CostDonut** | FE/components/GodView/CostDonut.tsx | **Not about cost.** It counts active agents by role. | FE/components/GodView/Sidebar.tsx:63 | the `agents` prop |
| **UsageLimitHoldCard** | FE/components/UsageLimitHoldCard.tsx | One Needs-you row listing every Claude Code session stopped at the usage-limit menu, each marked "Resumes automatically at …" or "Waits for you", with Resume all and Stop buttons | FE/components/DecisionsPanel.tsx:171 | FE/lib/usageLimitHold.ts `fetchUsageLimitHold` calls `GET /api/usage-limit-hold`, polled every 5 s in FE/lib/useDecisions.ts:703. The label comes from `usageLimitHoldLabel()`, e.g. "17 agents stopped on the weekly usage limit, resets …" |
| **LimitResetNotice** | FE/components/chat/LimitResetNotice.tsx | Above the composer: "Your weekly limit resets at about HH:MM" plus a "Send when limits reset" button | FE/components/chat/ComposerFooter.tsx:755 (conversations only) | `useScheduledMessages` (FE/components/chat/scheduledMessages.ts:109) calls `GET /api/conversations/:name/scheduled-messages`, which returns `{supported, limit, messages}` |
| **UsageLimitCard** | inside FE/components/chat/messagesTimeline/PaneChoiceCard.tsx:358 | In the chat timeline: the limit headline, reset text, and one button per menu option (no option is pre-selected, because one of them spends usage credits) | PaneChoiceCard.tsx:105 when `choice.usageLimit` is set | the pending pane-choice feed (`PendingPaneChoice.usageLimit`) |
| **LowCostModePill** | FE/components/LowCostModePill.tsx | "Low-cost mode" chip shown while `background_ai.cheap_mode` is true; clicking it opens Settings → Background AI | FE/App/AppChrome.tsx:219, in `topbar-exception-chips` | `GET /api/settings` (query key `['settings']`) |
| **costWarning** | FE/components/shared/costWarning.tsx | Warning triangle on expensive models: "extreme" at ≥ $60 per 1M tokens, "high" at $30–59 | FE/components/chat/ModelPicker.tsx:489,653; FE/components/shared/ModelPicker/ModelPicker.tsx:285,313 | `model.costPer1MTokens` from the model catalog (src/lib/model-capabilities.ts, src/lib/settings-model-catalog.ts) |
| **GitHubQuotaPill.tsx** | FE/components/GitHubQuotaPill.tsx | **Not a pill.** It exports `GitHubQuotaSection`, a block that shows "X of Y GraphQL points left this hour" and the top callers. | Inside the `SystemHealthPill` popover (FE/App/AppChrome.tsx:222) | **Pushed through the read-model:** `github_quota.changed` event, then `selectGitHubQuota` (FE/lib/store.ts:719) |
| GitHubRateLimitBanner | FE/components/GitHubRateLimitBanner.tsx | Banner shown while GitHub calls are paused | AppChrome.tsx:94, in the notices row | read-model |
| **CliproxyAccountsPanel** | FE/components/Settings/sections/CliproxyAccountsPanel.tsx | One row per CLIProxy account: provider logo, email, plan, each window's percentage ("weekly 62% · resets in 3d 4h"), routing rank, state, "checked N min ago", a Refresh button | FE/components/Settings/sections/ProviderManagementSection.tsx:642 | `fetchCliproxyAccounts(refresh)` (FE/App/api.ts:153) calls `GET /api/cliproxy/accounts[?refresh=1]`. Fetched once when the panel mounts; it does not poll. |
| Claude plan badge | ProviderManagementSection.tsx:309, 377 | "MAX plan · default_claude_max_20x" | Settings → Providers | `GET /api/settings/claude-auth`, from src/lib/claude-auth.ts (`subscriptionType`, `rateLimitTier` read from `~/.claude/.credentials.json`) |
| **ContextWindowMeter** | FE/components/chat/ContextWindowMeter.tsx, FE/lib/contextWindow.ts (ported from t3code) | Per-conversation context fill, with an input/cache breakdown in a popover | FE/components/chat/ComposerToolbar.tsx:145; FE/components/CommandDeck/ConversationTerminal.tsx:83 | `contextUsage` carried on the conversation messages stream and in conversation rows |
| Conversation and agent cost | ConversationTerminal.tsx:78 (`totalCost`); FE/components/CommandDeck/ZoneB.tsx:197–261 (`costSoFar`, cost per hour) | Running cost of one conversation or agent | Command Deck | WS: messages stream `totalCost`, agent snapshot `costSoFar` |
| Project Home spend | FE/components/Stage/HomePane/useHomeData.ts:42 (`useProjectSpend`) | "Spend this week" with today's spend underneath | Project Home | `/api/costs/summary?project=PREFIX`, 20 s timeout |
| Other | FE/components/GodView/confluence/useConfluenceData.ts:771 and :444 (live `cost.event_recorded`); FE/components/Pipeline/PipelineView.tsx:246 (`useCostStream` with limit 500); FE/components/MetricsPage.tsx (`/api/metrics/costs`); FE/components/Settings/SettingsPage.tsx:233 (`/api/costs/background`); FE/components/Settings/hooks/useJevSettings.ts (`/api/jev/usage`); FE/components/SpecialistAgentCard.tsx (`/api/specialists/:name/cost`); FE/hooks/useHandoffData.ts (`/api/agents/:id/cost`); FE/components/issue-view/IssueHeaderFacts.tsx; FE/components/frame/deck/useIssueCosts.ts and FE/components/KanbanBoard.tsx (`/api/costs/by-issue`) | | | |
| Dead or unused | FE/components/BudgetWidget.tsx has no importers. FE/components/DisplayCurrencyBootstrap.tsx is mounted in main.tsx:92 and fetches `/api/costs/display-currency` into FE/lib/displayCurrency.ts (`useMoneyFormat`, `formatCost`, the `<Money>` component). | | | |

## 2. App shell and where a lower-left widget would go

- The shell is **FE/App.tsx:848–860**: `<AppChrome/>` (the top bar), then a flex row containing `<LeftColumn …/>` and `<main>` with `<AppRoutes>`.
- The left column is **FE/components/frame/LeftColumn.tsx**, an `<aside data-testid="left-column">` laid out top to bottom:
  1. `ProjectSwitcher`, `LeftNav` and `NewConversationButton`
  2. a scrolling `left-column-lists` area (conversations, issues, workspaces)
  3. a spacer `<div className="flex-1"/>`, used when the column is collapsed
  4. **`<LeftColumnFooter …/>`**, at about lines 194–200
- **The footer is FE/components/frame/LeftColumnFooter.tsx.** It is a `data-testid="left-column-footer"` div with a top border, laid out as one `flex-nowrap` icon row containing:
  - Settings
  - `MachinesNavItem variant="footer"`
  - the version button
  - Rebuild (dev builds only)
  - `FreshnessIndicator` (`ml-auto`)
  - the `?` shortcuts button
- When the column is collapsed to 48 px, the footer becomes a vertical icon stack (`flex-col items-center`).
- Below 900 px the whole column becomes a drawer, so the footer is only visible while the drawer is open.
- **Ways to host the widget:**
  - A new block in `LeftColumn.tsx` directly above `<LeftColumnFooter>`, which would be visible on every route. It needs a compact variant when collapsed.
  - Or a new first item in the footer row.
- **Closest existing patterns:**
  - Footer button: `FE/components/sidebar/MachinesNavItem.tsx`, which has a `variant="footer"` mode and a `collapsed` prop and uses react-query with a 30 s refetch.
  - Popover detail view: `FE/components/SystemHealthPill.tsx` (popover with `HealthSection` children).
  - Read-model push: `GitHubQuotaSection`.
- **Places the widget would not appear:** the standalone routes return early in App.tsx:124–150 (shared conversation, terminal, popouts, and `/m` mobile via `MobileApp`).

## 3. Server and library data layer

### Cost recording and aggregation
- **Claude Code live recording:** a `PostToolUse` hook prices each turn (`sync-sources/hooks/record-cost-event.ts`). Events are written to `~/.overdeck/costs/events.jsonl` (src/lib/costs/events.ts) and to the `cost_events` table in `~/.overdeck/overdeck.db`.
- The cost read and write entry point is `CostResolver` / `CostWriter` / `CostDoorLive` in src/lib/overdeck/cost.ts.
- **Reconciliation sweeps:** src/lib/costs/reconciler.ts (Claude transcripts under `~/.claude/projects`) and SRV/services/cost-reconcile-service.ts, started at SRV/main.ts:585 and run every 5 minutes. The source union is `claude | ohmypi | codex | acp | prime-agent | grok | antigravity | wal` (cost.ts:521).
- **Parsers** in src/lib/cost-parsers/:
  - `jsonl-parser.ts`: Claude Code
  - `codex-parser.ts`: Codex rollout `token_count.info` only
  - `ohmypi-parser.ts`: Pi / oh-my-pi
  - `kimi-parser.ts`, `muse-parser.ts`: called from src/lib/runtimes/kimi-code.ts, src/lib/runtimes/muse.ts and src/lib/conversations/; these two are not in the reconcile source union
  - `prime-agent-parser.ts`
- **Collectors** in src/lib/costs/: `codex-collector`, `grok-collector`, `antigravity-collector`, `prime-agent-collector`, `acp-turn-usage-collector`.
- Codex app-server live cost: `codexNotificationCost()` in src/lib/codex/app-server-host.ts:841 handles `thread/tokenUsage/updated`.
- I did not confirm OpenCode coverage.
- **Aggregation:** src/lib/overdeck/cost-sync.ts (`getCostForIssueAggregate`, `getDailyTrendsSync`, `getModelRollup`, `getBackgroundCostBySource`), src/lib/costs/aggregator.ts (`budgetWarning` at 80% of an issue budget), SRV/services/dashboard-cost-snapshot.ts and SRV/services/issue-cost-resolver.ts.

### Routes
- `SRV/routes/costs.ts`:
  - `GET /api/costs/summary` returns `{today, week, month}`, each `{totalCost, totalTokens, entryCount, byModel}`. Accepts `?project=`. Windows come from `usageWindowStarts()`.
  - `GET /api/costs/stream` (`?since`, `?limit`) returns `{events, byIssue, count}`. Despite the name it is polled, not streamed.
  - Also: `by-issue`, `trends`, `by-model`, `issue/:id`, `by-agent`, `experiments`, `background`, `compute` (Fly compute cost), `POST rebuild`, `deduplicate`, `sync-wal`, `reconcile`.
- Other cost routes:
  - `SRV/routes/costs-digest.ts`: `/api/costs/request-digest`
  - `SRV/routes/fleet-usage.ts` with SRV/services/fleet-usage-cache.ts: `/api/fleet/usage`
  - `SRV/routes/display-currency.ts`: `/api/costs/display-currency`
  - `/api/issues/:id/costs` (SRV/routes/issues.ts:772), `/api/agents/:id/cost`, `/api/specialists/:name/cost`, `/api/discovered-sessions/cost`, `/api/metrics/costs`
- Route scopes are in SRV/route-scopes.ts:159 (`read:costs`).

### Pricing and currency
- Model prices: `DEFAULT_PRICING`, `getPricing`, `calculateCost` in src/lib/cost.ts:85–326. Per-1M prices for the model picker come from `costPer1MTokens` in src/lib/model-capabilities.ts.
- Fly compute prices: src/lib/costs/compute-pricing.ts and compute-cost.ts.
- Currency: src/lib/currency/exchange-rates.ts (ECB rates, base USD, 24 h cache), src/lib/currency/display.ts, and `packages/contracts/src/money.ts` (`DisplayCurrency`, `USD_DISPLAY`).

### Budgets, cost limits and low-cost mode
- Legacy budgets (`CostBudget`, `createBudget`, `checkBudget`) in src/lib/cost.ts:61, 541. Docs say the `pan cost budget` commands currently report zero.
- **Cost limits are warn-only and off unless configured:**
  - `CostLimitsConfig` in src/lib/cloister/config.ts:289 (`per_agent_usd`, `per_issue_usd`, `daily_total_usd`, `alert_threshold`).
  - `checkCostLimits()` in src/lib/cloister/cost-monitor.ts:48.
  - `checkCostAlerts()` in src/lib/cloister/service-health.ts:356 emits a `cost_alert` event and writes a log line. **Nothing in the UI consumes it.**
  - The code comment says the limits go in `config.yaml`; `features/costs.mdx` says `~/.overdeck/cloister.toml`. One of them is wrong.
- **Low-cost mode:** `background_ai.cheap_mode`, on by default (src/lib/config-yaml/schema.ts:78–89, merge.ts:787, src/lib/settings-api.ts:679). Background-AI spend: src/lib/background-ai/cost.ts.

### Usage-limit detection and the auto-resume hold (Claude Code only)
- **Pane detection:**
  - `usageLimitOfMenu()` and `USAGE_LIMIT_HEADLINE` in src/lib/pane-choice-menu.ts:340–390.
  - `paneChoiceFromText` in src/lib/session-pane-choice.ts:86.
  - src/lib/agent-input-detection.ts:244–251 sets reason `usage_limit`. A separate `rate_limit` reason at :328 catches the "keep current model / switch to" prompt.
  - src/lib/agent-enrichment.ts:130–134 maps these to the `usageLimit` and `rateLimit` Needs-you kinds.
  - Test fixture: `src/lib/__fixtures__/claude-code-usage-limit/weekly-limit-menu.txt`.
- **Transcript detection:**
  - src/lib/overdeck/conversation-provider-error.ts reads `isApiErrorMessage` records with `error: rate_limit` or HTTP 429, and takes `quotaLimits.rateLimitType` (`five_hour`, `seven_day*`) and `quotaLimits.resetsAt`. If those are missing it falls back to parsing "resets …" text (src/lib/overdeck/limit-reset-text.ts).
  - src/lib/overdeck/conversation-usage-limit.ts: the `USAGE_LIMIT_READER` table is true only for `claude-jsonl`; ohmypi, codex, acp, kimi, muse and prime-agent are all false.
  - src/lib/overdeck/codex-provider-error.ts always sets `usageLimit: null`.
- **The hold:**
  - Pure rules in src/lib/usage-limit-hold.ts: `usageLimitWindowOf`, `stopAndWaitOptionIndex` (it never picks the credits option), `resolveHoldResetAt`, `holdResumeMode`, `isDueForAutoResume`.
  - Service SRV/services/usage-limit-hold.ts scans panes every 30 s, keeps the hold set in memory, and runs resumes one at a time while watching system pressure. It can be disabled with `OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME`. It starts at SRV/main.ts:225 and only on the primary dashboard.
  - Routes SRV/routes/usage-limit-hold.ts: `GET /api/usage-limit-hold`, `POST /resume-all`, `POST /stop`.
- **Scheduled sends:** SRV/routes/conversation-scheduled-messages.ts, `pan tell --when-limit-resets` (src/cli/commands/tell.ts) and src/lib/mcp/tools-schedule.ts.

### CLIProxy account pool (the only live plan-usage reader)
- **src/lib/cliproxy-pool.ts:**
  - `listPoolAccounts()` reads CLIProxy's management API (`GET auth-files`).
  - `readPool()` calls the provider usage endpoints through CLIProxy (`POST api-call`, with `$TOKEN$` substitution), for enabled `codex` and `claude` accounts only.
  - Claude: `/api/oauth/usage`, `five_hour` and `seven_day` only (it ignores other `seven_day*` keys such as model-specific weekly windows), plan hard-coded to "Claude subscription".
  - Codex: `/wham/usage`, `primary_window` and `secondary_window`, labelled 5-hour or weekly by window length, `plan_type`.
  - Returns `PoolSnapshot { checkedAt, managementAvailable, accounts: PoolAccount[] }`, where each account carries `windows: PoolWindow{label, usedPercent, resetsAt, windowSeconds}`, `weeklyResetsAt`, `exhausted`, `error` and `usageRead`.
- **src/lib/cliproxy-routing.ts:**
  - The host dashboard runs a controller 10 s after start and then every 5 minutes. **It only reads upstream usage when a provider has two or more enabled accounts.**
  - `planPriorities` implements reset-first routing.
  - The snapshot lives in memory (`getPoolSnapshot` / `readPoolSnapshot`).
- **SRV/routes/cliproxy.ts:** `GET /api/cliproxy/accounts` (5-minute max age, `?refresh=1`) and `/api/cliproxy/status`.
- **Which accounts end up in the pool:** `~/.codex/auth.json` is copied into the pool as `codex-primary.json` (`bridgeCodexAuthToCliproxy`, src/lib/cliproxy.ts:233). I found no code that adds the native Claude Code login (`~/.claude/.credentials.json`) to the pool. Claude accounts appear only if the operator adds them to CLIProxy themselves.

### Harness coverage

| Area | claude-code | codex | pi/ohmypi | kimi | muse | grok / antigravity / prime / acp | opencode |
|---|---|---|---|---|---|---|---|
| Cost events | live hook + sweep | sweep + app-server | sweep | via runtime adapter | via runtime adapter | sweep | not confirmed |
| Usage-limit detection | pane + transcript | none | none | none | none | none | none |
| Plan-usage percentages | only CLIProxy `claude` accounts | `codex-primary` account and other pool codex accounts | – | – | – | – | – |
| Context fill | yes | through `contextUsageFromParseResult` when the parser supplies usage | same | same | same | same | ? |

## 4. How data reaches the frontend, and the contracts involved

- **REST plus react-query polling** carries most of it: all cost routes, `/api/usage-limit-hold` (5 s), `/api/fleet/usage` (60 s), `/api/cliproxy/accounts` (on demand), and scheduled messages.
- **Read-model WS snapshot and events:**
  - `githubQuota`: SRV/read-model.ts:405, `packages/contracts/src/event-reducers.ts:132,342,782` (`github_quota.changed`), schema in `packages/contracts/src/types.ts:655`. This is the model to copy for pushing plan usage.
  - `cost.event_recorded` (`CostEventRecordedEvent`, `packages/contracts/src/events.ts:1339`), emitted from src/lib/overdeck/cost.ts:604.
  - Agent `costSoFar` (events.ts:298, types.ts:331).
- **WS RPC:** `pan.getConversationCost` and `pan.getConversationCostByWorkspace` (`packages/contracts/src/rpc.ts:62,879–888`, `ConversationCostSummary` in types.ts:925). `ContextUsage` schema at rpc.ts:173, carried on the messages stream (rpc.ts:287–318).
- **Contracts that already exist:**
  - `packages/contracts/src/usage-limit-hold.ts` (`UsageLimitWindow`, `UsageLimitHoldEntry`, `UsageLimitHoldSnapshot`, …), plain TS interfaces.
  - `packages/contracts/src/money.ts` (`DisplayCurrency`, `ExchangeRateSnapshot`).
- **Not in contracts:** the CLIProxy pool types. They are declared separately on each side (`CliproxyPoolSnapshot`/`Account`/`Window` in FE/App/api.ts, `PoolSnapshot` in src/lib/cliproxy-pool.ts). The fleet-usage and cost-summary response types are also defined locally in the frontend.

## 5. Docs

- `features/costs.mdx`:
  - how cost is counted
  - "API prices, not your plan bill"
  - attribution
  - Fly compute
  - where spend is shown
  - the Costs page
  - `pan cost`
  - cost limits (warn-only)
- `features/conversations.mdx:36` (context window meter) and `:249–266` (choice menus, usage-limit card, hold).
- `configuration/currency.mdx` (display currency).
- `configuration/harnesses.mdx:1424` (CLIProxy accounts panel).
- `configuration/linked-machines.mdx` (fleet usage).
- `reference/settings.mdx:29` (Background AI / low-cost mode).
- `reference/token-spend-report.mdx`.
- `concepts.mdx:15` (app-bar chips).
- `features/mission-control.mdx:89` (Spend this week).
- `cli/conversation-commands.mdx:31,209` (`pan conv pending`, `--when-limit-resets`).
- `changelog.mdx:406,413`.
- `docs/CONFIGURATION.md:632` ("Account pool and reset-first routing").
- Background material: `docs/overdeck-remodel/services/cost.md`, `docs/overdeck-remodel/investigations/cost-audit.md`, `docs/prds/planned/PAN-724-agent-usage-analytics-dashboard.md`, `docs/PAN-2388-live-cost-reconcile-runbook.md`, `docs/CODEX-APP-SERVER-PROTOCOL.md`, `docs/USAGE.md`.

## 6. Gaps: plan-usage data Overdeck does not collect or show

1. **The main Claude Code login's 5-hour and weekly percentages.** `/api/oauth/usage` is only called for CLIProxy `claude` accounts. The native `~/.claude/.credentials.json` login only supplies plan name and tier. There is no direct reader. A new one could reuse `parseClaudeUsage` from cliproxy-pool.ts.
2. **Codex windows from the native path.** The rollout files already contain them: `token_count` records carry `rate_limits.primary/secondary {used_percent, window_minutes, resets_at}`, as the fixture `src/lib/cost-parsers/__tests__/fixtures/codex/rollout-nested-single-turn.jsonl` shows. `codex-parser.ts` ignores them. The app-server `account/rateLimits/updated` notification is never handled. `readAccount()` (`account/read`, src/lib/codex/app-server-manager.ts:347) exists but nothing calls it. The only Codex window data today comes from `/wham/usage` through the pool.
3. **Fresh pool data with a single account.** With one account per provider, usage is only read when `/api/cliproxy/accounts` is called. There is no background refresh, no history, no persistence, and no read-model or WS push.
4. **Extra Claude windows.** Model-specific weekly windows (other `seven_day_*` keys) and any extra-usage or overage fields are dropped by `parseClaudeUsage`.
5. **Plan-usage limits for other harnesses.** Pi, Kimi, Muse, Grok, Gemini, OpenCode and API-key providers have no plan-usage or limit collection, and their usage limits are not detected (`USAGE_LIMIT_READER` is true for `claude-jsonl` only).
6. **Usage over time.** There is no trend history of utilization, no burn-rate projection ("hits the weekly limit in about N hours"), and no per-account attribution of cost events. Cost events do not record which subscription account served them.
7. **Plan cost.** Every figure is at list API prices. There is no subscription cost or "value used vs. plan price" view (stated in the docs).
8. **Warnings before a limit is hit.** The hold and the notices only react after the menu or the 429 appears. Cost limits only write a log line, and `cost_alert` has no UI.
9. **The detail view the widget would open.** CostsPage is experimental-only and has no plan-usage tab. The CLIProxy panel sits deep in Settings → Providers and does not poll.
10. **Context fill coverage.** Per-conversation context fill exists. What may be missing is coverage for harnesses whose parsers do not supply `latestAssistantUsage`, and for agents shown outside the composer and conversation terminal.