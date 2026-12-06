I've finished the research; nothing was written to disk. All paths below are under `/home/eltmon/Projects/t3code/`. A few areas I only read shallowly, and they are flagged at the end.

Two conventions run through the whole UI, so keep them straight when reimplementing:
- **Limit bars show what is left.** They fill with the remaining %. They turn warning at 20% left or less and error at 10% or less. Their tick marks "even pace" (the share of the window's time still left).
- **The context-window bar shows what is used.** It fills with the used %. It turns warning at 80% used and error at 90%. Its tick marks the auto-compact threshold.

---

# 1. UI surfaces

## 1A. Usage page (`/usage`, a full-screen modal)
**Files:** `apps/web/src/components/usage/UsagePage.tsx`, `UsageLimits.tsx`, `UsageLimitsPooled.tsx`, `UsageProviderChart.tsx`, `UsageShareBar.tsx`, `UsageModelDialog.tsx`, `UsagePriceOverrides.tsx`, `UsageAccessDialog.tsx`, `usageBreakdown.ts`, `usageProviders.ts`, `usageShortcuts.ts`, `usagePagePreferences.ts`

**How to open it**
- The "Usage" item in the sidebar footer (bar-chart icon), in `sidebar/SidebarChrome.tsx`.
- `Mod+U`, which toggles the page and also closes it.
- Command palette: "Open usage".
- Clicking any limit row in the thread details panel.

**Header**
- A breadcrumb: `Usage › [Environment filter ▾] › [Provider filter ▾]`.
- A period toggle: `Past 24h | 7 days | 30 days | 90 days`. It is hidden in Limits view, because limits have no period.
- A metric toggle: `Cost | Tokens | Limits`.
- A refresh button, labelled "Refresh limits" or "Refresh usage".
- On narrow widths the toggles become dropdown selects.

**Keys while the page is open:** `c`, `t`, `l` pick the metric. `Mod+Shift+1/2/3/4` pick the period.

**Saved preferences**
- Stored in localStorage under `t3code:usage-page-preferences:v1`: `{metric, windowDays, hiddenProviders}`.
- The default is the **Limits** metric with a 30-day period.

**Environment filter menu**
- "All environments" plus a checkbox per environment.
- Each environment shows a status: Unavailable, Update required, Connecting…, Scanning…, Refreshing…, "Updating Codex…", or Ready.
- A warning icon appears when some environments could not report usage.
- Notices: "Totals are partial while selected environments scan." and "Counted once across environments sharing a transcript directory: …". Contract-version mismatches are also listed.
- The last item, "Model prices", opens the price dialog.

**Provider filter:** "All providers", or a checkbox per provider with its icon.

**Usage-access prompt**
- Title "Show agent usage?", body "T3 Code reads these from each agent, system-wide. Pick which agents to allow."
- One row per agent, with buttons Allow / Don't allow.
- Each agent states what it reads (`client-runtime/src/state/usageAccess.ts`):
  - Claude and Grok: "Session history and sign-in"
  - OpenCode: "Usage database and Go key"
  - Antigravity: "Conversation history"
  - Cursor: "Account usage from Cursor"
  - Everything else: "Session history"

**Empty states:** "Connect an environment to see limits/usage." and "Select an environment to see limits/usage." While loading, skeletons show and figures dim to 40% opacity after a 150 ms delay.

### Limits view (`UsageLimitsPooled`)
**Section per provider**
- One section per driver: provider icon plus label.
- One card per window kind (Session, Weekly, Monthly, Other).
- Cursor relabels its windows "Overall / Cursor Models / Other Models", each with a description, and hides a duplicate total.

**Card left column**
- The window label.
- A large remaining figure, e.g. "**42%** left", plus a pace icon:
  - Rising-trend icon: "Ahead of pace: spending faster than the window elapses"
  - Gauge icon: "On pace with the window"
  - Falling-trend icon: "Under pace: headroom left for the rest of the window"
- With more than one account: "↻ +X% in 2h 5m", meaning the next reset restores X% of the pool.

**Pooled bar:** one segment per account in an equal-width grid.
- Fill is the remaining % in the provider color at 35% opacity.
- A diagonal-stripe region (20% opacity) shows the share that will refill at the next reset.
- The even-pace tick is cut into the bar as a 6px gap with a 2px line.
- Wide layout: each segment shows the account name, its %, and a chip "↻ 2h 5m · [ticket icon] N" (N = banked reset credits).
- Narrow layout: segments are numbered, with legend rows below.
- An account with a $0 spend cap gets a dashed "$0 cap" placeholder.

**Segment popover** (opens on hover or click; one popover is shared across the page)
- Avatar and name. The email is redacted until clicked ("Click to reveal email").
- Rows:
  - Plan
  - "Signed in" (environments) or "Via" (hub)
  - Left: N%
  - Resets: time · in 2h 5m
  - Even pace: "X% left by now"
  - Restores: "+X% of pool"
- Reset-credit choices, each with a "Use" button.

**Reset credits**
- Clicking "Use" opens a confirm dialog: "Use a reset credit?", with the choice's description and buttons Cancel / "Use credit".
- Progress shows as "Using reset credit…".
- Outcomes:
  - "Reset applied. Your windows have cleared."
  - "Nothing to reset right now."
  - "No reset credit left."
  - "That credit was already redeemed."
- Otherwise the server's error text is shown.

**Other blocks**
- HTTP quota sources: a bordered section per source and account, with rows "Label — N% left · resets in …".
- External usage links: a card such as the ChatGPT one (OpenAI icon, account list, "View usage in ChatGPT with your connected account.") with a "Manage usage ↗" button.
- A warning alert listing notices, e.g. "Codex: Could not read limits.", "Hub: No accounts reported.", "No Codex, Claude, or Grok accounts. Skipped X."
- Empty state: "No provider on the selected environments reports subscription limits."

**Refresh behavior**
- Entering Limits view, or a change in the connected environments, triggers an automatic refresh.
- That refresh calls `server.refreshProviders({limitsOnly:true})`.
- Automatic refreshes are throttled to one per 5 minutes per environment (`refreshUsageLimits` in `client-runtime/src/state/usage.ts`); the manual button is not throttled.
- "now" only advances when you refresh, so the page doesn't repaint on a timer.

### Cost and Tokens views (`UsageOverview`)
**Headline**
- The total ($ or tokens), then "N sessions · API estimate".
- An info popover appears when some records are unpriced: "API estimate excludes X% unpriced records."
- A row "ChatGPT shared usage [Manage usage]" appears when a provider uses ChatGPT subscription sharing.

**Provider list**
- Ranked by the current metric.
- Each row: color dot, icon, name, "N sessions", value, and "X% of cost · N tokens" (or "X% of tokens · $Y").

**Chart**
- Titled "Daily cost", "Daily processed tokens", "Hourly cost", or "Hourly processed tokens".
- Layered (not stacked) smooth areas per provider, drawn in SVG.
- Hover shows a vertical line and a glass tooltip listing each provider plus Total.
- A hidden table carries the same data for accessibility.

**Totals:** Processed tokens, Cached input, Uncached input, Output, Cache savings ($).

**Share bars**
- "Tokens by type": Input, Cache read, Cache write, Output.
- "Cost by type": the same plus Other.
- "Cost by speed": Standard, Fast, Ultrafast, with "Premium $X". Shown only when fast or ultrafast spend exists.

**Breakdown** (toggle Model | Day, or Hour for the 24h period)
- Model table: #, Model (with a mini bar in the provider color), Cost (or "Unpriced"), Share, Tokens.
- Time table: one column per provider, then Total and Tokens.
- Empty state: "No activity in this window."

**Model dialog** (click a model row)
- Stats: Cost, Tokens, Per 1M tokens, Cache hit. Cache hit = cached ÷ (uncached + cached + cache-write).
- The single-provider chart and the share bars.
- Footer when needed: "N tokens have no known price" with a [Set price] button.

**Custom model prices dialog** (`UsagePriceOverrides.tsx`)
- Description: "Prices and mappings apply to all past and future usage…".
- An "Apply to" environment selector.
- Table columns: Model ID, Map to, Input, Output, Cache read, Cache write, all in USD per million tokens.
- Each row has an undo, remove, or "Reset to automatic" action.
- Note: "Blank cache rates use the input price. Enter 0 for free tokens…".
- Each environment shows its own save status: Saved, Saving…, or "Not saved · error".

## 1B. Thread details panel: "Usage limits" and "Context window" cards
**Files:** `apps/web/src/components/chat/ThreadDetailsUsage.tsx`, `ThreadDetailsUsage.logic.ts`, `ThreadDetailsPanel.tsx`, `threadDetailsItems.ts`

**How it is surfaced**
- The panel opens from a header toggle (square-menu icon, "Toggle thread details") in `PanelLayoutControls.tsx`. It appears either as a popover or as a docked panel.
- The `usage` and `context` items are **off by default** (`defaultVisible: false`).
- They are turned on in Settings › Appearance › Thread details (client setting `threadDetailsItems`).
- Users of the retired Labs flag `threadDetailsUsageEnabled` keep them on.

**Row layout:** label | 3px hairline bar | value. Hovering a row shows a tooltip on the left.

**Limit rows (for the thread's current provider)**
- Value "N%" is the remaining %.
- Bar color: error at 10% left or less, warning at 20% or less, otherwise foreground at 80%.
- The tick marks pace.
- Tooltip:
  - "Weekly: 42% left"
  - "Ahead of pace · 30% of the window left"
  - "Resets in 2d 3h · Tue 4:00 PM"
  - "Open usage"
- Clicking a row navigates to `/usage`.

**Pool rows** apply when the instance sends requests through a CLIProxy hub (the instance's endpoint equals the hub's origin).
- Tooltip "…% left across N accounts".
- "+X% in 2h · time" for the next refill.
- "From [hub labels], Signed-in accounts".

**Problem states**
- When limits can't be read, the row reads "Limits — Unavailable", with the notice in the tooltip.
- When usage access is still needed, the row reads "Limits [Set up]", which opens the usage-access dialog. A session without the provider-manage scope sees "Unavailable" instead.

**HTTP quota rows** come from sources whose `providerInstanceId` matches the thread's provider.

**Context row**
- Label "Context", muted bar fill = used %, warning at 80% used, error at 90%.
- Value "123k / 400k". Without a max it shows only used tokens.
- The tick is at `autoCompactThreshold / maxTokens`.
- Tooltip:
  - "Context: 31% used"
  - "123,456 of 400,000 tokens"
  - "Compacts automatically at about 267,000 tokens." (or "Context compacts automatically when needed.")
- Token formatting in `apps/web/src/lib/contextWindow.ts`: under 1k as an integer; under 10k as "1.2k"; up to 999.5k as "123k"; above that "1.2m".

**Verified absences**
- There is **no** context ring or meter in the composer; context appears only in this panel.
- `ThreadTokenUsageSnapshot.cost` is never rendered.
- The mobile app has no context-window UI.

## 1C. Composer
**`/usage-limits` slash command**
- The server injects it into a provider's command list only when that provider's driver has limit data (`withUsageLimitsCommands`).
- The client intercepts it (`useComposerSend.ts`) instead of sending it as a prompt.
- It opens an info banner above the composer (`ComposerUsageLimits.tsx`, `useUsageLimitsPanel.ts`):
  - Gauge icon, title "Usage limits".
  - Description: "Codex · work · ChatGPT Pro 200 Subscription", or "N accounts". Emails are redacted until clicked.
  - Body per account: compact rows `[Label  NN% left] [bar with pace tick] [pace icon  resets in 2h 5m]`, a "Manage usage" link when the provider has an external URL, reset credits with Use buttons, and notices.
  - It is dismissible ("Dismiss usage limits").
- When nothing is available, a toast says "Usage limits are unavailable for this provider".

**Fallback-model banner** (`modelFallbackBannerItem`)
- Shown when a new draft's default model is exhausted and a fallback is configured.
- Title "Using {fallback model}", description "{Provider} is out of usage · resets {time}", action [Use {default model}].
- Dismissal applies per provider and reset window.

**Usage-limit recovery banner** (`UsageLimitRecoveryBanner.tsx`)
- Warning variant with gauge icon, title "Usage limit reached".
- Description: "Resets {time}", "Reset {time}", "Resumes {time}", or "Reset time unavailable; retry manually".
- Actions: "Resume at reset", "Cancel auto-resume", or "Resume now"; and "Snooze until reset" or "Wake now".
- ChatGPT-sharing variant: OpenAI icon, "ChatGPT usage limit reached", and a [Manage usage] button.
- Workspace-cap variant: "You've reached your workspace's limit for using your ChatGPT plan in other apps." with [Copy request for admin], which copies a fixed admin request text.

**Compact-and-send** (`ComposerPrimaryActions.tsx`)
- Applies to an idle Claude thread with at least 200k context tokens whose prompt cache has expired. The cache TTL comes from the turn; the fallback is 70 minutes.
- The send button becomes "Compact and send", with tooltip "Summarize {N} tokens of history, then send".
- A toggle "Compact {N}" / "Keep {N}" chooses between compacting and keeping the full history.

## 1D. Errors, timeline, sidebar, notifications
- **Thread error banner** (`ThreadErrorBanner.tsx`): usage-limit errors use the warning variant instead of error. ChatGPT-sharing caps get special copy plus Manage usage or Copy request for admin.
- **Sidebar**:
  - Row status "Limited" in warning color (`Sidebar.logic.ts` maps `lastErrorClass === "usage_limit"` to `limited`).
  - The hover card says "Usage limit reached" in warning color.
  - A project containing limited threads rolls up to "attention".
- **Notifications** (`ThreadNotificationCoordinator.tsx`): toast "Usage limit reached" with the thread title and an "Open thread" action. Also sound and OS notifications.
- **Timeline**: compaction rows ("Compacting context", "Context compacted after {age} idle"). A goal line shows "Goal hit a usage limit" or "Goal reached its token budget" with "12k / 50k tokens · 5m · 3 checks" (`client-runtime/src/state/threadExecution.ts`, `presentProviderGoal`).

## 1E. Settings and onboarding
- **Providers › Usage providers** (`settings/UsageProviderSettings.tsx`, `AddUsageLimitSourceDialog.tsx`)
  - Buttons [Add hub] and [Add HTTP source]. Each source row shows "CLI Proxy" or "HTTP quota source" (plus "· Disabled" when off) and a Remove button with a confirm.
  - Add hub dialog: Hub URL (placeholder `https://hub.example.ts.net:8318`), Management key, Label (optional). Description: "Show the quota of every Codex, Claude, and Grok account the hub pools…".
  - Add HTTP source dialog: Endpoint URL, Bearer token (optional), Label (optional).
- **Threads › Usage limits** (`SettingsPanels.tsx`)
  - "Resume after usage limits" (`autoResumeLimitedThreads`).
  - "Snooze until limits reset" (`snoozeLimitedThreads`).
- **Threads › Fallback model** (`ProjectDefaultsSettings.tsx`, `fallbackModelSelection`): "Used for new threads when the default model's provider is out of usage."
- **Providers › Compact idle threads** (`idleCompaction`, also per instance): "When you return", "Before the cache expires (beta)", or "Never".
- **Claude instance setting "Auto-compact after"** (`autoCompactWindow`): 100,000 to 1,000,000 tokens; it feeds the context-bar tick.
- **Plan label** on provider cards (`settings/providerStatus.ts` `providerAuthLabel`), e.g. "ChatGPT Pro 200 Subscription" or "Max".
- **Keybindings page** lists the commands as "Usage: Toggle", "Usage: Cost", etc.
- **Settings search** has entries for usage providers, fallback model, snooze/resume, thread details, and compact idle threads.
- **Onboarding** (`onboarding/WelcomePage.tsx`): checkbox "Also show my usage stats from these agents, which can read their sign-in to check limits", which sets `usageAccess: "allowed"`.
- **ChatGPT welcome dialog** (`ChatGptWelcomeCoordinator.tsx`): "Your ChatGPT plan is connected… Manage your shared usage and any credit settings in ChatGPT." with [Manage usage] and [Continue].

## 1F. Mobile app (`apps/mobile/src/…`; partly shallow)
- **Usage tab** (`features/usage/UsageRouteScreen.tsx`): Cost / Tokens / Limits, and periods 24h / 7d / 30d / 90d. It adds extras the web page doesn't have:
  - "Raw token cost" with "* if billed at full API rate"
  - "N per active hour/day"
  - Cache savings "Nx the raw cost"
  - "X% of observed input"
  - "incl. N reasoning"
  - Status lines: "Usage up to date", "Disconnected · showing saved usage", "Waiting for connection…"
- **Limits** (`features/usage/UsageLimitsPooled.tsx`), the composer banner (`features/threads/ComposerUsageLimits.tsx`), and the recovery card (`features/threads/UsageLimitRecoveryCard.tsx`) mirror the web versions.
- **Home-screen widget** "Subscription usage" (`widgets/SubscriptionUsage.tsx` for iOS, `.android.tsx`, `subscriptionUsageSnapshot.ts`, config in `app.config.ts`):
  - Covers Codex and Claude only.
  - iOS sizes: small, medium, large, extra large, and the Lock Screen rectangular accessory.
  - Settings: Codex limits and Claude limits, each Both / Session / Weekly.
  - Shows up to 2/4/6 windows depending on size; the Lock Screen shows only the tightest limit.
  - Per-account segments; account names are reduced to initials so emails are never stored.
  - The app refreshes the data at most every 5 minutes. Snapshots expire after 15 minutes or at the next reset, after which the widget says "Open T3 to refresh".
  - Status lines: "N accounts · pooled", "Next reset …", "Tap to connect in T3".

---

# 2. Data layer per provider

## Shared contract and merge logic
**`packages/contracts/src/providerUsageLimits.ts`**
- `ServerProviderUsageWindow {id, kind: session|weekly|monthly|other, label, modelIds?, providerIds?, usedPercent 0–100, resetsAt?, windowDurationMins?}`.
- `ServerProviderUsageLimits {checkedAt, windows, zeroSpendCap?, credentialFingerprint?, resetCredits?, externalUsage?{label,url}, needsUsageAccess?, unavailable?{reason: unsupported|probeFailed, message?}}`.
- `ServerProviderResetCredits {availableCount, nextExpiresAt?, nextCreditId?, options?[{creditId,label,description,availableCount,expiresAt?}]}`.
- Also defined here: `UsageLimitSourceSnapshot`, `HttpQuotaResponse {version:1, accounts[{id,label,providerInstanceId?,windows[]}]}`, `UsageLimitsReport`, and `ProviderConsumeResetCredit{Input,Result}` with outcomes reset / nothingToReset / noCredit / alreadyRedeemed.

**Where limits travel**
- On each provider snapshot as `ServerProvider.usageLimits` (`contracts/src/server.ts`), streamed through `subscribeServerConfig`.
- Hub snapshots ride an opt-in `usageLimitSourcesUpdated` stream event.
- Advertised capabilities: `usageLimitSources`, `usageLimitsCommand`, `httpUsageLimitSources`.

**Merge rules** (`packages/provider-core/src/server/usageLimits.ts`)
- `clampPercent`; windows sorted by kind, then id.
- `applyUsageLimitsUpdate`: sparse live updates merge by window id and keep the previous `resetsAt` and duration.
- `resolveUsageLimitsAfterProbe`: a failed probe keeps the last good bars.
- `withUsageAccess`: returns `needsUsageAccess:true` until the user allows access.

**Client math** (`packages/shared/src/usageLimits.ts`)
- `remainingPercent = round(100 - used)`.
- `elapsedShare = (duration - (resetsAt - now)) / duration`.
- Pace: used% minus elapsed% greater than 5 means ahead, less than -5 means under, otherwise on.
- `paceRemainingPercent` gives the tick position.
- `resetCountdown`: now / momentarily (under 1 minute) / in.
- Accounts deduplicate by `driver:email[:workspaceId]` or a credential fingerprint. The freshest `checkedAt` wins, with credits and plan tracked separately (`collectLimitAccounts`).
- **Pooling** (`collectLimitPools`):
  - Codex pools by window kind; other drivers pool by kind and id.
  - Weighted by plan capacity: Codex Plus 1, Pro 100 = 5, Pro 200 = 20 (session and weekly). Claude session: Pro 1, Max 5, Ultra 20.
  - Summed with Neumaier compensated summation.
  - When an account's weekly allowance is spent, its session window shows as 100% used, refilling at the later of the two resets.
- `exhaustedUsageWindow` and `resolveNewThreadModelSelection` drive the fallback model, with per-driver rules for Cursor, Antigravity, Codex's individual cap, and OpenCode Go.
- Copy lives in `packages/shared/src/usageLimitsCopy.ts`:
  - `formatDuration` gives "2d 3h", "2h 5m", or "5m".
  - Notices: "Allow usage access to show this agent's limits.", "This account has no subscription limits.", "Could not read limits.", "No limits reported."

## Codex (ChatGPT plan rate limits)
**Probe** (`apps/server/src/provider/CodexProvider.ts`, `probeCodexUsageLimits` / `readCodexRateLimits`)
- Spawns a `codex app-server` helper and calls `account/read`, `config/read`, then `account/rateLimits/read`.
- That last call is made only when `codexRoutesSpendNativeQuota` holds: the account needs OpenAI auth, isn't an API key, and the config routes to native OpenAI. Otherwise limits are `unsupported`.
- Timeout is 20 s.
- The response fields read: `rateLimits`, `rateLimitsByLimitId.codex` (preferred), `rateLimitResetCredits`, `accountId` (becomes the workspaceId).

**Mapping** (`apps/server/src/provider/codexUsageLimits.ts`)
- `primary` becomes "Session" (5 h). On Free and Go plans it is monthly instead.
- `secondary` becomes "Weekly".
- Kind derives from `windowDurationMins`: 30 days or more is monthly, 7 days or more is weekly.
- `resetsAt` arrives as epoch seconds.
- `individualLimit.remainingPercent` becomes "Monthly credit limit" (used = 100 - remaining).
- Snapshots whose `limitId` isn't "codex" (model-specific limits) are ignored.
- Reset credits: count, plus the earliest expiry among available credits.

**Live updates** (`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`)
- The `account/rateLimits/updated` notification is merged (`mergeCodexRateLimits`).
- Only changed windows are pushed (`codexRateLimitsToUpdate`) through `onUsageLimits` into `snapshot.applyUsageLimits`.

**Fields on the wire that T3 ignores:** `credits {hasCredits, unlimited, balance}`, `spendControlReached`, `limitName`, `normalModelSlug`, `rateLimitUpsell`, `ordinaryUsageAllowed`.

**Plan label** (`codexPlanLabel`):
- free → "ChatGPT Free Subscription"; go → "Go"; plus → "Plus"; pro → "Pro 200"; prolite → "Pro 100"; promax → "Pro 500".
- business, team → "Business"; self_serve_business_prolite → "Business Premium".
- enterprise variants → "Enterprise"; edu variants → "Edu"; unknown → "ChatGPT Subscription".

**Redeeming a reset credit** (`Drivers/CodexDriver.ts`)
- Calls `account/rateLimitResetCredit/consume {idempotencyKey}` with a 20 s timeout.
- Serialized per auth home by `apps/server/src/provider/resetCreditCoordinator.ts`, which reuses the UUID key until an outcome arrives.
- Afterwards it re-probes up to 3 times with exponential backoff from 1 s.

**Other behavior**
- Watching `auth.json` (250 ms debounce) triggers a re-probe.
- Reset time for a limited thread: the latest reset among exhausted windows (`codexUsageLimitResetAt`). If none is known, it is parsed from the error text "Try again at 3:37 PM." (`codexMessageResetAt`, in Codex's TZ, plus 1 minute). When the first request fails with a 429 before any push, it also calls `account/rateLimits/read`.

**ChatGPT subscription sharing (managed Codex)** (`Drivers/CodexManagedProvider.ts`)
- Limits are always `unsupported` with the message "ChatGPT tracks subscription usage across connected apps…".
- They carry `externalUsage = {label:"ChatGPT usage", url:"https://chatgpt.com/#settings/Usage"}`.
- Error codes `subscription_sharing_usage_limit_exceeded` and `subscription_sharing_workplace_individual_usage_limit_exceeded` drive the ChatGPT banners.

## Claude (subscription 5-hour and weekly)
**Probe** (`apps/server/src/provider/ClaudeProvider.ts`, `Drivers/ClaudeDriver.ts`)
- A promptless Agent SDK query; reads `init.account` (email, `subscriptionType`, `apiKeySource`).
- Calls `q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors:true})`, which returns `rate_limits_available` and `rate_limits`.
- When rate limits aren't available, limits are `unsupported`, e.g. on an API key.

**Mapping** (`apps/server/src/provider/claudeUsageLimits.ts`)
- `five_hour` becomes "Session" (300 minutes); `seven_day` becomes "Weekly".
- Each `model_scoped[]` entry becomes "Weekly · {Model}" (id `seven_day_<token>`).
- Spend: when `spend {used, limit}` in minor units with a matching currency is present, it is used; otherwise `extra_usage` used ÷ monthly limit. Either becomes "Monthly spend" (kind monthly).
- `extra_usage.monthly_limit == 0` sets `zeroSpendCap`.

**Live updates** (`ClaudeAdapterV2.ts`)
- `rate_limit_event` frames carry `utilization` on a 0–1 scale and `resetsAt` in seconds. Only `five_hour`, `seven_day`, and the named overage bucket are kept.
- A `status:"rejected"` with no overage allowed blocks the turn and posts the notice "Claude usage limit reached. This turn is paused until the 7-day limit resets in 2h 5m."

**Subscription label:** Pro / Max (5x) / Ultra (20x) / Team / Enterprise / Free.

**Reset credits** (`apps/server/src/provider/claudeResetCredits.ts`)
- Requires usage access, saved OAuth, and **non-macOS**, because it reads `<configDir>/.credentials.json` for `claudeAiOauth.accessToken`.
- `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` with headers `anthropic-beta: oauth-2025-04-20` and UA `claude-cli/{version} (external, cli)`.
- Grants are grouped into options: "5-hour reset", "Weekly reset", "Fable reset", "Full reset".
- Redeeming: `POST /api/organizations/{organizationUuid from .claude.json}/reset_rate_limits {program:"cedar_ember", grant_id, request_id}`.
- Errors such as "rate limiting resets", "cooling down", and "Sign in to Claude again" are surfaced to the user.

**Caching:** the capabilities probe is cached per binary plus HOME plus access flag. The cache is invalidated after a redemption, on sign-out, and when the account switches.

## Other providers
- **Cursor ("Grok Build")** (`packages/provider-cursor/src/server/usageLimits.ts`)
  - `POST {endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage` with a bearer token from `CURSOR_AUTH_TOKEN`, or an exchanged `CURSOR_API_KEY`.
  - `planUsage.{totalPercentUsed, autoPercentUsed, apiPercentUsed}` become monthly windows that reset at `billingCycleEnd`.
  - Spend history uses `GetFilteredUsageEvents` (`accountUsage.ts`; shallow).
- **OpenCode** (`packages/provider-opencode/src/server/usageLimits.ts`, `v2/usageLimits.ts`)
  - `GET https://opencode.ai/zen/go/v1/usage` with the Go key gives "Go · Session/Weekly/Monthly".
  - v2 also adds console budgets "Console · {scope} · …" (kind other) and an external usage link. Shallow.
- **Antigravity** (`apps/server/src/provider/antigravityUsageLimits.ts`)
  - Runs `agy usage --json` (version 1.5.22 or later); groups produce "{Group} · 5-hour/Weekly".
  - Messages include "Update Antigravity to 1.5.22…" and "Sign in with Google…". Shallow.
- **Muse** (`packages/provider-muse/src/server/usageLimits.ts`): an account report becomes Session and Weekly windows, with the tier as the plan.
- **Pi and Grok native:** no limits. Grok limits come only through a hub.

## CLIProxyAPI hubs and HTTP quota sources
**Files:** `apps/server/src/usage/UsageLimitSources.ts`, `cliproxyApi.ts`

**Hub endpoints**
- The hub management API lives at `{hub}/v0/management/{auth-files | api-call | reset-quota}` with `Authorization: Bearer {managementKey}`. The management key can come from a secret provider.
- Per account, the hub proxies these calls:
  - Codex: `https://chatgpt.com/backend-api/wham/usage` plus `/rate-limit-reset-credits`.
  - Claude: `https://api.anthropic.com/api/oauth/usage`.
  - xAI: `https://cli-chat-proxy.grok.com/v1/billing?format=credits`, giving a "Weekly", "Monthly", or "Subscription" window.
- Hub credit redemption uses a UUIDv5 per account and credit, so retries dedupe across environments.

**HTTP sources:** `GET url` (optional bearer) returns the `HttpQuotaResponse` JSON. Timeout 10 s.

**Behavior**
- Polled on the provider-health interval and on settings changes.
- `hubPoolResetAt` and `UsageLimitResetFallback` compute a thread's reset when every routed account is spent.
- `hubRoutes` matches models; it strips a `[1m]` suffix and `(effort)` suffixes.

## Cadence, timeouts, caching
- **Provider and hub polling** (`packages/shared/src/backgroundActivitySettings.ts`): Performance every 1 min, **Balanced every 5 min (the default, `DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL`)**, Battery saver every 15 min. Polling pauses when the host is locked or on low power, depending on the profile.
- A failed check is retried after 30 s. While usage reads keep failing, a usage-only probe re-runs (`managedProvider.ts`, `recoverUsageOnInterval`).
- `limitsOnly` refreshes skip full health checks.
- Persistence:
  - **Live limits:** I found no persistence for `usageLimits`; it appears to live in memory only. I did not verify this.
  - **Pricing table:** cached at `{stateDir}/usage-model-rates.json`.
  - **Transcript scans:** cached at `usage-scan-cache-v18.json`.

## Per-thread token and context window
**Contracts**
- `OrchestrationV2ProviderTurn.tokenUsage` (`OrchestrationV2ProviderTurnTokenUsage {usedTokens, maxTokens, input/cached/output/reasoning, promptCacheTtlMs, autoCompactThreshold, promptCacheExpiresAt, updatedAt}`).
- `turnTokenUsage`, used only for telemetry in `apps/server/src/telemetry/ProviderUsageAnalytics.ts`.
- `providerThread.contextUsage` (`ThreadTokenUsageSnapshot`).
- `thread.usageLimitResetAt` and `limitRecovery`.
- All are persisted as event-payload JSON in `apps/server/src/orchestration-v2/ProjectionStore.ts`.

**Per provider**
- **Codex:** `thread/tokenUsage/updated` gives used = `last.totalTokens` and max = `modelContextWindow`.
- **Claude:**
  - Used = input + cache_creation + cache_read + output, taken from the last message iteration.
  - Max comes from the model catalog or the result's reported window.
  - Threshold = `autoCompactWindow − 33,000`.
  - Prompt-cache TTL is 1 h or 5 min, read from `cache_creation`.
- **ACP agents:** `extractContextUsage` per agent flavor.
- **Cursor, Pi, Muse:** they report it too.

**Client derivation** (`packages/client-runtime/src/state/contextWindow.ts`)
- `latestProviderTurnTokenUsage` takes the newest report for the active provider thread; a forked thread inherits the source's usage.
- `deriveLatestContextWindowSnapshot`: a completed compaction newer than the usage report wins (`afterTokenCount`); then live turn usage; then `providerThread.contextUsage`.

**Idle compaction:** `apps/server/src/orchestration-v2/IdleCompaction.ts` compacts 2 minutes before the cache expires, at 200k tokens or more.

## Spend and token history (Cost and Tokens views)
**Server:** `apps/server/src/usage/UsageService.ts`, `usageAggregation.ts`, `usagePricing.ts`, `usageScanCache.ts`, `usageTranscriptReader.ts`

**RPCs**
- `server.getUsageSummary` with `{sinceDay, untilDay, timeZone, resolution: day|hour (24h max), awaitRefresh, provisional, modelFilter}`.
- `server.refreshUsageRates`.

**Response:** buckets of day/hour × provider × model with `UsageTokenTotals`, `costUsd`, `cacheSavingsUsd`, `categoryCostUsd`, fast/ultrafast/premium, `costSource` (providerReported / modelPriced / unpriced), sessions, sources, pricing status, and `accessRequests`.

**Transcript sources** (read only for instances with `usageAccess === "allowed"`)

| Provider | Where history comes from |
|---|---|
| Codex | `$CODEX_HOME/sessions` (`token_count` / `token_usage_record` events; tier from `thread_settings_applied`) |
| Claude | `~/.claude/projects` |
| Grok | `~/.grok` |
| Pi | `~/.pi/agent/sessions` |
| Muse | `sessions/*/session.jsonl` |
| OpenCode | `opencode*.db` / storage |
| Antigravity | `.db` conversation stores |
| Cursor | Cursor API events |

**Pricing**
- LiteLLM `model_prices_and_context_window.json` from GitHub raw, with the GitHub API as fallback.
- 24 h TTL, a 60 s refetch floor, and an early refetch when an unlisted model appears.
- Context tiers and fast/ultrafast multipliers are supported.
- User overrides: `usagePriceOverrides`, `usageModelAliases`, `usageModelFilter`. History retention: `usageHistoryRetentionDays` (default 92).
- Cache savings = cached tokens × (input rate − cache-read rate).

**Client:** merged across environments with dedupe by source fingerprint and contract version 6 (`packages/shared/src/usageMerge.ts`). Formatting in `packages/shared/src/usageFormat.ts`: tokens as K/M/B/T; percentages shown as "<0.1%" or ">99.9%".

---

# 3. Flat list of user-visible capabilities
1. Usage page reachable from the sidebar, `Mod+U`, the command palette, and thread-detail limit rows.
2. Metric switch Cost / Tokens / Limits, with single-key shortcuts c/t/l.
3. Period switch 24h / 7d / 30d / 90d (`Mod+Shift+1–4`); the 24h period buckets by hour.
4. Metric, period, and hidden providers persist in localStorage.
5. Multi-environment filter with per-environment scan and status labels and coverage warnings.
6. Provider filter (show or hide each provider).
7. Manual refresh button, plus automatic limits refresh on open, throttled to 5 minutes per environment.
8. Per-agent consent ("Show agent usage?") before reading transcripts or sign-in files; also offered during onboarding.
9. Limits view grouped per provider, one card per window kind (Session, Weekly, Monthly, Other).
10. Large "N% left" figure per pooled window.
11. Pace indicator: ahead, on, or under, as an icon plus a tick at the even-pace position.
12. Multi-account pooled bar, weighted by plan capacity, one segment per account.
13. Hatched preview of what the next reset refills, and "↻ +X% in …" countdown.
14. Per-account popover: plan, where it's signed in or via which hub, % left, reset time and countdown, even pace, restore %, credits.
15. Account emails redacted until clicked; initials chips with hashed colors.
16. Reset-credit display ("N reset credits banked · next expires in …", typed Claude options) and redemption behind a confirm dialog, with outcome messages.
17. `$0` spend-cap placeholder segment.
18. Cursor's three allowances (Overall, Cursor Models, Other Models), each with a description.
19. Claude per-model weekly windows ("Weekly · Opus") and a "Monthly spend" window.
20. Codex "Monthly credit limit" window; Free and Go plans use a monthly primary window.
21. External "Manage usage ↗" links (ChatGPT usage page, OpenCode console).
22. Notices for failed or unsupported reads and for hubs with no or skipped accounts.
23. CLIProxyAPI hub integration: add or remove a hub (URL, management key, label), pooling Codex, Claude, and xAI accounts.
24. Generic HTTP quota sources (JSON v1 format), shown on the Usage page and per thread.
25. Cost view: total API-estimate cost, sessions, unpriced-share info, per-provider shares.
26. Tokens view: processed tokens per provider and shares.
27. Daily or hourly per-provider area chart with a hover tooltip and totals.
28. Totals: processed, cached input, uncached input, output, cache savings.
29. Share bars: tokens by type, cost by type, cost by speed with the speed premium.
30. Breakdown by model (ranked, mini bars, Unpriced marker) or by day or hour.
31. Model drill-down dialog: cost, tokens, cost per 1M tokens, cache-hit %, chart, mix.
32. Custom model prices and model-ID mapping per environment, in USD per million tokens, applied retroactively.
33. Automatic pricing from LiteLLM with a 24 h cache; provider-reported costs preferred when present.
34. "ChatGPT shared usage" row with a Manage-usage link.
35. Thread details "Usage limits" card (opt-in): remaining %, color thresholds at 20 and 10, pace tick, tooltip, click through to `/usage`.
36. Thread details pooled hub rows: "% left across N accounts", next refill, sources.
37. Thread details "Set up" button when usage access is missing.
38. Thread details "Context window" card (opt-in): used/max tokens, color thresholds at 80 and 90, auto-compact tick, tooltip.
39. Context accounting after compactions, provider switches, and forks.
40. `/usage-limits` slash command that opens an inline limits banner in the composer.
41. Fallback model used automatically for new threads when the default is exhausted, with an explanatory banner and a "Use {default}" action.
42. Usage-limit failure classification: warning-styled error banner, a "Limited" sidebar status, a toast and sound notification.
43. Reset-time derivation: provider snapshot, then error-text parsing, then hub pool fallback.
44. Per-thread "Resume at reset", "Cancel auto-resume", "Resume now", "Snooze until reset", and "Wake now".
45. Global settings to auto-resume and/or snooze limited threads; auto-resume sends "Continue where you left off."
46. ChatGPT-plan-in-other-apps caps: dedicated copy, Manage usage, and "Copy request for admin".
47. Plan or subscription label shown on provider cards and in limit popovers.
48. Live limit updates mid-turn from Codex `account/rateLimits/updated` and Claude `rate_limit_event`.
49. Background polling on a profile-dependent interval (1, 5, or 15 min) with a 30 s retry after failures.
50. Compact-and-send / Keep toggle for idle Claude threads with large context and an expired cache.
51. Idle compaction modes and the Claude "Auto-compact after" window setting.
52. Context-window model option (e.g. 1M) chosen in the traits picker and shown in the composer footer.
53. Goal token budget display ("12k / 50k tokens") and the "Goal hit a usage limit" state.
54. Mobile Usage tab with parity plus raw-cost, per-active-period, and cache-ratio extras.
55. iOS and Android "Subscription usage" widget for Codex and Claude, with a per-provider Session/Weekly/Both setting, tightest limit on the Lock Screen, and expiry after 15 minutes or at reset.

---

**Read only shallowly:** OpenCode v1/v2 limits, Cursor `accountUsage.ts`, Antigravity, the ACP `usage_update` handler, mobile widget layouts beyond their strings, the projection-store SQL, and the per-agent transcript parsers other than Codex. `apps/docs` has no content, and the marketing copy only says "No keys resold. No quota caps."