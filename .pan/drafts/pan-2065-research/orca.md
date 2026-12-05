# Orca AI usage, rate-limit and cost features: complete inventory

All paths are under `/home/eltmon/Projects/orca/src/` unless they start with `/`. Short forms used below: **SB** = `renderer/src/components/status-bar/`, **RL** = `main/rate-limits/`, **SU** = `shared/agent-usage/`. Files marked **[strings only]** I only searched for text, so their layout is not confirmed.

Three negatives to know up front:
- **No near-limit OS notification or toast exists.** Nothing in `main/` sends a notification about usage, and the status-bar attention pill has no usage logic. The only reactive alerts appear after an agent actually hits a limit (section 3D).
- **Gemini CLI usage was removed.** `migrateStatusBarItems` in `shared/status-bar/status-bar-defaults.ts` drops `'gemini'`. Google usage now comes through Antigravity (`agy`).
- **There is no CHANGELOG.** The only user doc is `/home/eltmon/Projects/orca/docs/site/content/docs/agents/usage-tracking.mdx`.

The doc and the code disagree in two places; the code wins:
- The doc promises "a warning chip when you cross 80%". In code, status-bar bars are always grey. 80% only decides which chips survive when the bar is too narrow, and when pool countdowns appear.
- The doc's provider list leaves out Copilot, Muse and DeepSeek.

---

## 1. The lower-left widget (status-bar usage area)

### Where it sits
- `<StatusBar>` is mounted at the bottom of the app shell in `renderer/src/app-shell/AppRootSurfaces.tsx:178`. The bar is 24 px tall, has a top border and uses the title-bar background (`SB/StatusBarSurface.tsx`).
- `StatusBarUsageArea` (`SB/StatusBarUsageArea.tsx`) is the bar's first, leftmost child. That is the lower-left widget.
- When space runs short, the usage area gives way first but keeps at least 64 px (`min-w-16`) so it stays clickable.

### Layout, left to right
1. **Unit label**: "Used" or "Remaining" in 11 px muted text, shown when any chip shows a percentage (`UsageUnitLabel`, `SB/usage/usage-unit-label.tsx`).
2. **One chip per provider** (`ProviderSegment`, `SB/usage/StatusBarProviderSegment.tsx`).
3. **"+N" overflow pill** for chips that don't fit (`SB/usage/usage-overflow-chip.tsx`).
4. **Refresh button** (`RefreshCw`, 11 px).
   - Tooltip: "Refresh usage data". Aria label: "Refresh rate limits".
   - Spins while any provider is fetching; disabled while a refresh runs.

Chips 1–3 sit inside one button that opens the Usage popover (section 2). Its aria label is "Usage". Its tooltip is the remote host's name when usage comes from a remote host.

### Providers and order
Order: claude, codex, antigravity, opencode-go, kimi, minimax, grok, cursor, copilot, zcode, muse, deepseek. "Not set up on this host" placeholders sort last (`SB/composition/use-status-bar-controller.ts`).

Display names come from `SU/display/usage-provider-windows.ts`. Icons come from `ProviderIcon` in `SB/usage/provider-usage-panel.tsx`.

### What a chip shows in each state (`ProviderSegment`)

| State | What the user sees |
|---|---|
| idle, or fetching with no data | Icon + "···" in muted text. Deliberately static, no pulse. |
| `unavailable` | Icon + "--" at 50% opacity |
| A notice rather than a failure (not set up, no subscription) | Icon + "--" |
| A real failure with no data | Muted warning-triangle icon (14 px) + provider icon. The message is in the aria label ("Claude: Sign-in expired") and in the popover row. |
| Waiting for the CLI to run (a calm error) | Icon + status text, e.g. "Updates when Claude runs" |
| Has data | Icon (12 px). Detailed mode adds a 48×6 px grey mini bar for the tightest window. Then each window as "42%" plus a label, separated by "·". |
| Stale | A trailing 11 px warning triangle. "Stale" means status is `error`, it is not a notice, and either it isn't a calm CLI wait or it is more than 30 min old (`CALM_STALE_USAGE_MAX_AGE_MS`). |
| Overage active | Appends "· $12.34 bal", "· 1,200 credits" or "· Unlimited". This happens when a window is at least 99.5% used (`CAP_THRESHOLD_PERCENT`) and overage is enabled with a positive balance. |
| Prepaid only (DeepSeek) | "$4.20", or "¥12.50 · $4.20" for several currencies |

### The two display modes (setting `statusBarUsageMode`, default `'compact'`, in `shared/status-bar/status-bar-usage-mode.ts`)

Section logic lives in `getStatusBarUsageSections` (`SB/composition/status-bar-usage-sections.ts`).

**Detailed** (`verbose`)
- Sections are session, weekly and Fable. Monthly appears only when there is no session or weekly window.
- The session and weekly labels show **time left until reset**, e.g. `42% 3h 54m · 18% 4d 2h · 7% Fable`. Without a reset time they fall back to "5h" or "wk" (`formatRateLimitWindowChipLabel` in `SU/rate-limits/rate-limit-window-label.ts`).
- Antigravity groups its pools: `Gemini 42% 5h · 10% wk │ Claude …`, with a 1 px divider between groups (`SB/usage/usage-grouped-pools.tsx`). A pool at 80% or more gets its countdown in parentheses (`formatPoolWindowLabel`, `SB/usage/usage-pool-label.ts`).
- Cursor shows its named pools with the name first, e.g. "Cursor Models 64%". Pools: "Cursor Models", "Other Models", "On-demand".
- Copilot shows its "AIC" bucket. Copilot Free has none, so it falls back to Chat or Completions.

**Compact**
- One headline per provider (`getUsageHeadlineSection`, `SB/usage/usage-headline-sections.ts`):
  - Cursor shows "Cursor Models".
  - Copilot shows "AIC".
  - Everyone else shows their most-used window, Fable included.
- Time windows show a bare percent. Named windows keep their name.
- Tooltip: "Claude 42% used" or "Claude Fable 96% used", plus the host name (`formatUsageChipTitle`).
- When the user's setting is compact, the number is in foreground color and the "%" is 0.82 em at 70% opacity.

### Colors
Bars in the status bar are always plain grey (`bg-muted-foreground/40`, `PLAIN_USAGE_BAR_CLASS` in `SB/usage/usage-health-tone.ts`).

Health colors appear **only** in a provider's details card and in account gauges:

| Used | Color |
|---|---|
| below 80% | `emerald-600` / `emerald-500` |
| 80–89% (`USAGE_WARNING_PERCENT = 80`) | `yellow-600` / `yellow-500` |
| 90% and up (`USAGE_URGENT_PERCENT = 90`) | `red-500` |

The color always follows **used**, even when the user displays "remaining".

### Percent display (`SU/display/usage-percentage-display.ts`)
- Setting `usagePercentageDisplay` is `'used'` (default) or `'remaining'`.
- Used is rounded first, then remaining = 100 − rounded used.
- Non-finite input shows as 0, never as "100% remaining".

### Fitting into a narrow bar
- Every chip is pre-rendered off-screen at three sizes: full, compact, and percent-only (`USAGE_ROW_LEVELS` in `SB/composition/status-bar-usage-collapse.ts`, measured by `use-usage-row-widths.ts`).
- The roomiest size that fits wins. If even percent-only doesn't fit, chips fold into "+N" (`pickCollapsedUsageChips`): calm chips go first, from the end; chips at 80% or more go last.
- The "+N" tooltip reads "Also: Codex 12% used, …".

### Custom text template (Settings → Appearance → Status bar → "Usage format")
- Setting `statusBarUsageFormat = { template, byProvider? }` (`shared/status-bar/status-bar-usage-format.ts`).
- Placeholders: `{provider} {plan} {5h} {7d} {fable} {30d} {5h.reset} {5h.resetAt}` (24-hour clock) `{buckets} {balance}`, plus `.reset`/`.resetAt` for each window.
- Text in `[ … ]` is dropped when any placeholder inside it is empty.
- Example: `{provider}[ | 5h: {5h} ({5h.reset})][ | 7d: {7d}][ | Fable: {fable}][ | 30d: {30d}]`.
- The editor shows a live preview against sample data, a Reset button and "Leave empty to use Orca's built-in format." (`renderer/src/components/settings/appearance/StatusBarUsageFormatSetting.tsx`, renderer in `SB/usage/usage-format-template.ts`).
- The data model supports per-provider overrides, but I saw no editor for them.

### Countdowns
`useResetCountdownClock` (`SB/usage/useResetCountdownClock.ts`) wakes once, just after the next minute boundary, or the next hour boundary when the reset is a day or more away (`getResetCountdownNextTickDelay`, `SU/rate-limits/rate-limit-reset-format.ts`).
- Format: "47m", "3h 54m", "6d 7h", or "now".
- Chips scrolled out of view stop their countdowns.

### Empty state (`SB/usage/StatusBarUsageEmptyCta.tsx`)
Shown when nothing is configured anywhere.
- Button: chart icon + "Configure usage tracking".
- Hover card (260 px):
  - Title "Agent usage limits".
  - "Connect your AI provider accounts to see their usage in real time and easily switch between accounts."
  - "Supports:" followed by Claude, OpenAI, OpenCode and Kimi icons.
  - Button "Connect an account", which opens Settings → Accounts.
  - Eye-off button "Hide from status bar" (sets `usageEmptyStateDismissed`).
- On a remote host: the bar shows "--", and the card shows the host name, "No usage yet. Sign in there." and an [Accounts] button.

### One-time notices (`SB/usage/StatusBarUsageChangeNotices.tsx`, `StatusBarUsageChangeNoticeCard.tsx`, `UsagePercentageDisplayChangeNotice.tsx`)
- A 320 px card floats above the meters after a 1.8 s delay. Escape or "Got it" dismisses it for good.
- "Usage display is now compact": "One headline metric per provider. Choose Detailed in the Usage menu to show more limits."
- "Usage now shows % used": "Prefer remaining? Change it in Settings." with [Open Settings] [Got it].

### Right-click menu on the bar (`SB/composition/StatusBarVisibilityMenu.tsx`)
- Checkbox items: "Claude Usage", "Codex Usage", "Antigravity Usage", "OpenCode Go Usage", "Kimi Usage", "MiniMax Usage", "Grok Usage", "ZCode Usage", "Muse Usage", "Cursor Usage", "Copilot Usage", "DeepSeek Balance", plus non-usage items.
- They toggle `statusBarItems`. Defaults are in `shared/status-bar/status-bar-defaults.ts`.

### When a provider chip appears (`SB/composition/status-bar-provider-visibility.ts`, `status-bar-agent-gating.ts`)
All of these must hold:
- Its item is in `statusBarItems`.
- It has a usable reading, **or** credentials are known to exist, in which case it shows a pending "···" chip.
- For claude, codex, kimi, grok and muse: the CLI is found on PATH. Unknown detection counts as found.
- Antigravity also shows when targeting WSL or when it has a reading. ZCode also shows when a plan key is saved.
- MiniMax, Cursor, Copilot, DeepSeek and OpenCode Go need no CLI.

### Remote and WSL owners (`SB/usage/use-owner-usage-rate-limits.ts`, `owner-usage-rate-limits.ts`, `use-wsl-owner-usage.ts`)
When agents run on an SSH or paired host, or in a WSL distro, the bar shows **that host's** usage.

---

## 2. The detail view the widget opens

Clicking the widget opens `UsageRosterPanel` (`SB/usage/UsageRosterPanel.tsx`) as a dropdown that opens upward from the left edge. It is 440 px wide and stays clear of the status bar (32 px bottom padding). Opening it records the `usage-tracking` feature interaction.

### Header
- Left: **"Usage"** (13 px, semibold), then " · all agents", then a refresh icon.
- Right: a **"Used ⇅" / "Left ⇅"** toggle. It flips the persisted setting and keeps the menu open.
- Below: a segmented **Detailed | Compact** control.
  - Detailed tooltip: "Full usage with bars, labels, and percentages".
  - Compact tooltip: "Condensed usage: one summary per provider".
  - This control also sets the status-bar mode.

### Rows
Sorted by highest *primary* usage. Fable and MCP windows don't count toward the sort.

Each row has a 20 px icon tile, the name, and " · Plan" in muted text (`formatPlanLabel`, `SB/usage/usage-roster-formatting.ts`). Claude `max_5x` shows as "Max" and `max_20x` as "Ultra". Codex `plan_type` is title-cased ("ChatGPT" keeps its casing). "unknown" shows nothing.

**Detailed row**
- Right side: "Resets in 3h 12m", for the soonest reset still to come.
- Second line, indented 30 px: one metric per window. Each is a 10 px label ("5h", "wk", "Fable", "Monthly", "MCP", "Plan", or a pool name), a 28×5 px grey bar and "42%" (`DetailMetric`, `SB/usage/usage-roster-metrics.tsx`).
- The Fable metric's tooltip reads "Fable weekly limit: 96% used".

**Compact row** (`SB/usage/UsageRosterRowSummary.tsx`), right side:
- Reset countdown "3h 35m". Hidden when the popover is narrower than 340 px.
- Or, when a Fable/MCP window is at 90% or more and the headline is not, a "Fable 93%" flag in its place.
- Then a 30×5 px grey bar and "42%".
- With no headline: "Not checked", or a Fable-only value, or the prepaid balance.

**Row with no usage** (`SB/usage/usage-roster-row-state.ts`)
- Status text: "Loading usage…", "not signed in", "Usage unavailable", "No usage data", or a provider-specific label.
- Provider labels include "Sign-in expired", "Refresh failed", "Network issue", "No subscription", "Updates when Claude runs", "Run Kimi to refresh", "Waiting for Claude session" (`SU/status-copy/usage-error-copy.ts`).
- Remote placeholders: "Not configured on {{server}}" / "No usage from {{server}}", with an info-icon note.
- A "Sign in" pill when sign-out is confirmed. It opens that provider's section in Settings → Accounts.

### Footer
- **"Usage details & history ›"** opens Settings → Stats & Usage for the owning host (`handleUsageDetails`).
- **"Manage Accounts… ›"** opens Settings → Accounts.

### Drilling into a row (submenu, 440 px, `SB/usage/ProviderDetailsMenu.tsx`)

**Claude, Codex and Antigravity** use the "account" layout (`ClaudeSwitcherForOwner.tsx`, `CodexSwitcherMenu.tsx`; `AntigravitySwitcherMenu.tsx` **[strings only]**):

1. **Runtime toggle** (`AccountRuntimeToggle`). A radio group such as "Host | Ubuntu (WSL)", shown only when there is more than one runtime. Aria label "Claude usage runtime" / "Codex usage runtime". Choosing one re-fetches that runtime's usage.
2. **Header**: provider name, then "Updated 5m ago" / "just now" / "Not yet updated" (`ProviderIdentityCard`).
3. **Card**:
   - The active account's label (email or workspace) and the Used/Left toggle.
   - Per window: a bold label ("5h", "Weekly", "Fable", "Monthly", "Plan", "MCP", or a pool), then " · resets in 3h 35m", with the value on the right. Below it, a **full-width 6 px bar colored by health**.
   - **Extra-usage block** (`SB/usage/provider-extra-usage-section.tsx`). Title is "Usage credits" for Claude, "Credits" for Codex, "Zen balance" for OpenCode Go, and "Balance" otherwise.
     - Spend bar: grey below 80%, then yellow or red. No green.
     - Text: "$12.00 / $50.00" and "24% used", then "Balance $X".
     - Other forms: "N credits available", "Unlimited", "Limit $X".
   - Error block: "Refresh failed — showing cached data".
4. **Accounts list** (`SB/accounts/AccountSwitchList.tsx`, `AccountSwitchRowItem.tsx`, `AccountUsageGauge.tsx`):
   - Heading "Accounts" with a "Used"/"Left" column header.
   - Each row: a checkmark if active, label plus a detail line, and on the right a gauge. The gauge is a 30×5 px **health-colored** bar plus value for the account's tightest primary window (5h or weekly).
   - Other right-side states: "Not checked" (tooltip "Updates when Claude runs"), a loading skeleton, or an inline "Sign in" button.
   - Groups: "Signed out" (Claude) and "Usage unavailable" (Codex).
   - Clicking a row **switches the active account**. Failure shows the toast "Claude account update failed." Afterwards Orca handles running sessions (`handleRunningClaudeSessionsAfterSwitch`).
   - With a single account the list is replaced by "Add another account…". Otherwise "Manage Accounts…" follows.
   - Opening the Claude submenu fetches readings for inactive accounts and reloads the account list.
5. **Codex only**:
   - "N rate-limit resets available" and "Next expires in 2d 3h", with a [Reset now] button (`SB/accounts/CodexResetCredits.tsx`).
   - The button opens a dialog. Title "Reset Codex limits?". Body "This uses one Codex rate-limit reset credit for {{account}} … resets any eligible usage windows immediately." A "Don't ask again" checkbox sets `skipCodexRateLimitResetConfirm`. Buttons [Cancel] [Reset now] ("Using reset…" while working).
   - In WSL the line reads "· not in WSL yet".
   - After a switch, a warning strip: "N Codex sessions are still on the old account." with [Restart N Sessions] (`CodexRestartStatusPrompt`).

**Every other provider** uses the default `ProviderPanel` (`SB/usage/provider-usage-panel.tsx`):
- Name, "Updated …", a divider, then the same health-colored window sections.
- Then extra usage, then the prepaid block (`PrepaidBalanceDetails.tsx`):
  - "Balance" or "Balance (USD)" with the total.
  - "Topped up $X" and "Granted $Y".
  - "Insufficient balance for API calls".

---

## 3. Other usage and cost features

### A. Settings → Stats & Usage (`renderer/src/components/stats/StatsPane.tsx`)
Navigation entry: "Orca stats plus Claude, Codex, OpenCode, Muse token analytics and Grok subscription usage." A host picker can show a remote host (`StatsHostScope.tsx`).

**Orca stats**
- Cards: "Agents spawned", "Time agents worked", "PRs created", and "Tracking since <date>".
- Empty state: "Start your first agent to begin tracking".

**"Usage Analytics"**, with a provider dropdown: Overview, Claude, Codex, OpenCode, Muse, Grok. Grok is hidden for a remote host.

**Overview** (`UsageOverviewPane.tsx`, `usage-overview-sections.tsx`, `usage-overview-model.ts`, `usage-overview-daily-series.ts`)
- Header: "Usage Overview", "Updated <time>", and "- some model prices are unavailable" when relevant. Per-provider failure lines. A refresh button.
- Empty state: "Start tracking tokens" with buttons Enable Claude / Enable Codex / Enable OpenCode / Enable Muse.
- Cards:
  - **Total tokens**, shown as 1.2k / 3.4M / 1.1B.
  - **Est. cost**, as "$0.0042" below a cent, otherwise "$12.34", or "n/a".
  - **Active days**.
  - **Cache share** = cache ÷ (new input + cache).
- **Daily intensity** heatmap:
  - Last 42 days, 14 or 21 columns.
  - Five levels: 0, ≤25%, ≤50%, ≤75% and above 75% of the busiest day.
  - A "Best: Nov 3" badge and a "Less … More" legend.
- **Token mix** bar: New input / Output / Cache, plus an "N reasoning" badge.
- **Providers** grid: "{n} enabled - {m} with data" and an "N sessions" badge. Each card shows:
  - Status badge Scanning / Enabled / Off.
  - "top model - top project".
  - Tokens, "N sessions - M turns/events", cost, a share bar and any scan error.
  - An Enable button when off.

**Per-provider panes**: Claude, Codex, OpenCode, Muse (`ClaudeUsagePane.tsx`, `CodexUsagePane.tsx`, `OpenCodeUsagePane.tsx`, `MuseUsagePane.tsx`, shell in `UsageTrackingPaneShell.tsx`)
- An opt-in enable switch, **off by default**.
- An options menu:
  - Scope: "Orca worktrees only" or "All local X usage".
  - Range: "Last 7 days", "Last 30 days", "Last 90 days", "All time".
- A refresh button. Caption: "<scope> • <range>".

Stat cards per provider:

| Provider | Cards |
|---|---|
| Claude | Input tokens, Output tokens, Cache read, Cache write, **Cache reuse rate** (footnote: cache read ÷ (input + cache read)), **Zero-cache-read turns**, Sessions / Turns, **Est. API-equivalent cost** ("• excludes unpriced models" when some models have no price) |
| Codex | Input, Output, Cached input, Reasoning output, Sessions / Events, Est. API-equivalent cost. Footnote: reasoning tokens are not priced separately. |
| OpenCode | Same as Codex, but **"Recorded cost"** read from OpenCode's own database |
| Muse | Total tokens; no cost ("Muse session logs record tokens but not cost…") |

Below the cards:
- **Daily usage**: a stacked bar chart of the last 10 days (`UsageDailyTokenChart.tsx`).
  - Hovering a segment shows "day / series: N tokens".
  - Chips below toggle each series; at least one must stay on.
  - Claude colors: Input sky, Output emerald, Cache read amber, Cache write fuchsia.
- **By model** / **By project** (`UsageBreakdownSection.tsx`): "Top model:" or "Top project:", then the top 5 rows. Each row: label, tokens, "N sessions • M turns", "• inferred pricing", "• $X".
- **Recent sessions** table (`UsageRecentSessionsTable.tsx`): Last active, Project, Model, Turns or Events, Input, Output, and Cache (Claude) or Total (Codex).

**Share** (Claude and Codex only; `ShareUsageButton.tsx`, `ShareUsageCard.tsx`)
- "Copy image" renders a dark gradient card ("Orca IDE · Claude Usage": est. cost, total tokens, top model, daily-tokens chart, sessions) to PNG with `toPng` and copies it.
- "Share on X" opens an `x.com/intent/post` link.

**Grok pane** (`GrokUsagePane.tsx`)
- "Weekly subscription credits from Grok CLI OAuth (~/.grok/auth.json). Same source as the status bar."
- "Weekly credits used", "Billing period reset", a "Grok account settings" link, and "Set up in Accounts".

### B. Settings → Appearance → Window → Status bar (`renderer/src/components/settings/appearance/AppearanceWindowSidebarSection.tsx`)
- **Usage percentages**: Used / Remaining. Deep-link id `usage-percentage-display`.
- **Usage format**: the template editor from section 1.
- Toggles for each status-bar item.

### C. Settings → Accounts
- **Claude usage polling** (`renderer/src/components/settings/accounts/claude/claude-oauth-usage-setting.tsx`):
  - Setting `claudeOAuthUsageEnabled`, default `true`.
  - Copy: "Uses your Claude Code sign-in to check usage, credits, and inactive accounts. Turn off to use live terminal readings only."
- **Credential sections** that feed usage:
  - MiniMax: cookie or API key.
  - OpenCode Go: session cookie, API key or workspace ID.
  - ZCode (GLM Coding Plan): API key, site z.ai or bigmodel.
  - DeepSeek: API key.
  - Cursor, Copilot, Grok.
  - Files: `renderer/src/components/settings/accounts/accounts-pane-usage-sections.tsx` and `.../accounts/usage/*` **[strings only]**.
- **Per-account usage** in the Settings account list (`use-observed-account-usage.ts`) **[strings only]**.
- **Running-session switch policy**: "Restart idle sessions" / "Always restart" / "Never restart" (`running-session-switch-setting.tsx`).

### D. Chat: reacting after a limit is hit

**Usage-limit card and dock in the transcript** (`renderer/src/components/native-chat/usage/NativeChatUsageLimitCard.tsx`, `NativeChatUsageLimitActions.tsx`, `NativeChatUsageLimitDock.tsx`, `native-chat-usage-limit-row-words.ts`) **[strings only]**
- Titles: "{{agent}} limit hit", "{{agent}} is back", "{{agent}} can continue now".
- Status lines:
  - "{{account}} is out of quota until {{time}} · Auto at {{autoTime}}"
  - "All {{agent}} accounts are out · first back {{time}}"
  - "Reset time unknown."
  - "You can continue at {{time}}."
  - "Orca will continue this chat at {{time}}."
- Chips: "Back at 3:05 PM", "Auto at …".
- Actions:
  - "Continue", described as "Asks the agent to continue where it left off. Use it once the limit resets."
  - Switch account. Reuses `ClaudeSwitcherMenu` with a chat action. If the chat can't move: "This chat cannot move to another account. Hand it off to another agent instead."
  - "Hand off to agent".
  - "Show details", "Copy error".
  - "Auto-continue on reset" and "Auto-continue settings…".
  - Cancel the scheduled continue, under "More actions".
  - Codex reset-credit errors: "Nothing to reset right now.", "No Codex reset credit is left on this account.", "That reset credit was already used."
- For the switch choices, the main process reads up to 2 backup accounts that lack a fresh reading (`pickSwitchBackups`, `RL/service/switch-backup-order.ts`).

**Auto-continue** (`use-native-chat-usage-limit-auto-continue.ts`, `shared/native-chat/transcript/continuation/native-chat-usage-limit-auto-continue.ts`)
- Setting `nativeChatAutoContinueAfterUsageLimit`, default `true` (`shared/settings/default-global-settings.ts:164`).
- Settings → Chat: "Continue chats automatically when a usage limit resets".
- At the reset, Orca sends: *"Continue where you left off. Retry with the same models you were using, including for subagents."* This applies to every chat with a known reset time.
- The setting is per host; a host too old to support it shows "Update Orca on {{host}}…" (`renderer/src/components/settings/chat/NativeChatUsageLimitContinueSetting.tsx`).

**How limits are detected** (main process)
- Claude (`main/claude/structured/journal/claude-usage-limits.ts`, `claude-limit-line.ts`):
  - Limit types map from `five_hour`, `seven_day`, `seven_day_opus`/`sonnet`/`overage_included` and `overage`.
  - Text forms parsed: the old "Claude AI usage limit reached|<epoch>"; "You've hit your session limit · resets 3pm (America/New_York)"; and the pooled-accounts message with "earliest reset at <ISO>".
- Codex (`main/codex/structured/catalog/codex-usage-limits.ts`):
  - The `account/rateLimits/updated` notification. A window at 90% or more counts as the spent one.
  - Error text "try again at 3:05 PM." / "try again at Jan 2nd, 2027 3:05 PM.". One minute is added because the text drops seconds.
- Other agents (ACP): `main/acp/acp-dialects/*` (devin, antigravity, cursor, opencode) **[strings only]**.
- Reset times more than 31 days away are ignored (`shared/agent-session/failures/agent-session-usage-limit.ts`).

**`/usage` in a Codex chat**
- The command "View account usage" opens a **"Codex usage"** modal (`NativeChatAccountUsageDialog.tsx`, `NativeChatAccountUsageCard.tsx`, `use-native-chat-account-usage.ts`).
- Messages include "Loading Codex usage…", "Codex usage isn't available with an API key…", "This Codex version doesn't report usage. Update Codex." and "Account used by this chat".

**Context-window ring** in the composer (`NativeChatContextUsageRing.tsx`)
- A 16 px ring, critical at 90% or more (`shared/native-chat/native-chat-context-usage-summary.ts`).
- Opens on hover (150 ms) or click.
- Shows "Context {{used}} of {{window}} tokens, {{percent}}% used" with a per-category breakdown. Rows outside the window read "Loaded on demand. Not counted in the used total."
- The `/context` command is "Show context usage".

### E. Bots sidebar (`renderer/src/components/bots/BotUsageLimitMark.tsx`, `use-bot-usage-limit-stops.ts`)
- An amber gauge mark on stopped chats, workers and runs.
- Short text: "Hit limit" or "Continues 3:05 PM".
- Tooltips: "{{agent}} hit its usage limit · resets {{time}}" or "Continues automatically at {{time}}".
- Badge: "Usage limit reached" with "Resumes …" or "Resets …".

### F. Mobile companion (`/home/eltmon/Projects/orca/mobile/src/accounts/`) **[file names only]**
- Accounts screen with the same switcher and usage readout, and the Codex reset credit (`MobileAccountsScreen.tsx`, `usage/usage-selectors.ts`, `usage/codex-reset-credit.ts`).
- `/usage` sheet: `/home/eltmon/Projects/orca/mobile/src/session/native-chat/usage/MobileNativeChatAccountUsageSheet.tsx`.

### G. Telemetry
`main/usage/reporting/token-usage/agent-token-usage-reporter.ts` reports how many tokens Orca worktrees used per local day, per provider. It sends only when telemetry is enabled, and saves before sending so a day is never sent twice.

### Not AI usage (same naming, ignore)
- `renderer/src/components/github/github-rate-limit-display.tsx`: GitHub API rate limits.
- `SB/resources/ResourceUsageStatusSegment.tsx`: memory and process usage.

---

## 4. Where the data comes from

### Shared reading shape (`SU/rate-limits/rate-limit-types.ts`)

`ProviderRateLimits` fields:
- Windows: `session` (300 min), `weekly` (10080), `fableWeekly`, `monthly` (43200), `buckets[]` (with optional `group`).
- Money: `extraUsage` (currency, with spent/limit/percent/balance; or credits, with balance/unlimited) and `prepaidBalance`.
- Codex: `rateLimitResetCredits`, `planType`.
- State: `updatedAt`, `error`, `status` (idle / fetching / ok / error / unavailable).
- `usageMetadata`: source (oauth / cli / web / live-session), `failureKind`, `retryAtMs`, the account the reading or attempt belongs to, and more.

`RateLimitState` holds one reading per provider, a "configured" flag per credential, Claude/Codex/Antigravity runtime targets, and inactive-account readings.

### Transport to the UI
- The renderer talks to the main process over IPC (`preload/api/agent-usage/rate-limits-bridge.ts`). Channels: `rateLimits:get`, `refresh`, `update`/`usageUpdate` (pushes), `fetchInactiveClaudeAccounts`/`Codex…`, `refreshClaudeForTarget`/`Codex…`, per-provider `refreshX`, `consumeCodexResetCredit`, `readUsageForRuntimeTarget`, `refreshOnOwnerReturn`.
- Renderer state lives in `renderer/src/store/slices/usage/rate-limits.ts`.

### Polling and caching (`RL/service/service-types.ts`, `service-polling.ts`, `service-result-policy.ts`)

| What | Value |
|---|---|
| Background poll | Every **15 min** (`DEFAULT_POLL_MS`), only while the window is visible, not minimized and focused, or while a mobile/web client is watching |
| Refetch floor | **5 min** (`MIN_REFETCH_MS`); activating the window refreshes when the last check is older |
| First refresh after startup | About 1 s after the window becomes active |
| Failure retry | 30 s × 2^(streak−1), capped at 15 min. Claude, Codex, Grok and Antigravity retry alone; other providers trigger a full cycle. |
| HTTP `Retry-After` | Honored (`retryAtMs`, `RL/providers/usage-retry-after.ts`) |
| Last good reading kept through errors | **30 min**, or **24 h** for 429s and tokens that renew on the CLI's next run. Windows whose reset has passed are dropped. The chip shows the stale warning icon. |
| Inactive-account fetch | Debounced 60 s; Codex probes staggered 2 s apart |

`setPollingInterval` exists but nothing outside tests calls it, so **15 min is effectively fixed**.

### Per provider (fetchers in `RL/providers/…`)

| Provider | Source | Credentials | Mapping |
|---|---|---|---|
| **Claude** (`claude/claude-oauth-usage-request.ts`) | `GET https://api.anthropic.com/api/oauth/usage` with headers `Authorization: Bearer`, `anthropic-beta: oauth-2025-04-20`, `User-Agent: claude-code/2.1.0`. 10 s timeout. Uses the account's `settings.json` proxy first (3 s; skips a dead proxy for 5 min). | Claude Code OAuth `claudeAiOauth.accessToken` from the macOS keychain (scoped to the config dir, then the legacy item) or `~/.claude/.credentials.json`, per `CLAUDE_CONFIG_DIR` (`claude-oauth-credentials.ts`) | `five_hour` → session, `seven_day` → weekly. Fable from `limits[]` (`kind: 'weekly_scoped'`, model "fable") or `fable_weekly` / `seven_day_fable`. `spend` / `extra_usage` → extraUsage (money in minor units ÷ 10^exponent). Enterprise seats with no 5h/7d windows get monthly = spend cap. `resets_at` accepts epoch seconds, epoch ms or ISO. |
| **Claude, live statusline feed** (`main/claude/hooks/statusline-script.ts`, `statusline-install.ts`, `SU/rate-limits/claude-statusline-rate-limits.ts`) | Orca installs a managed Claude Code `statusLine` script; it never replaces one the user set. The script stays silent (prints nothing) and, when the payload contains `"rate_limits"`, POSTs `paneKey`, `configDir` and `payload` to `http://127.0.0.1:<port>/statusline/claude`, at most every 15 s per pane. | Local hook token | `rate_limits.five_hour` / `seven_day` (`used_percentage`, `resets_at` in seconds). Identical posts within 30 s are dropped. A lower value with the same reset is treated as an old snapshot from an idle session. This is the **only** Claude source when polling is off. |
| **Claude, inactive accounts** | Same OAuth endpoint, using each saved account's config dir | Per managed account | Feeds the account gauges and "Not checked" |
| **Codex** (`codex/codex-fetcher.ts`, `codex-rpc-rate-limit-probe.ts`) | Main path: start `codex app-server` (short-lived, read-only), send `initialize` → `initialized` → **`account/rateLimits/read`** over JSON-RPC on stdio. Fallback, and the first choice for WSL homes: `GET https://chatgpt.com/backend-api/wham/usage` (`codex-backend-usage-client.ts`). | `<CODEX_HOME or ~/.codex>/auth.json` `tokens.access_token` and `ChatGPT-Account-Id` header (`codex-backend-auth.ts`). Inactive accounts use their own Codex homes (`RL/inactive-codex-home.ts`). | `primary`/`secondary` (or `primary_window`/`secondary_window`) are classified by duration (300 or 10080 ± 1 min); unknown durations keep the primary = session, secondary = weekly order. `individualLimit` → monthly. `credits` → credit balance. `plan_type` → plan. `resetsAt` in epoch seconds. Reset credits from `GET …/wham/rate-limit-reset-credits`; redeemed with `POST …/rate-limit-reset-credits/consume` (idempotency key), outcomes reset / nothing_to_reset / no credit / already redeemed. API-key logins → "unavailable". |
| **Antigravity** (`antigravity/antigravity-usage-command.ts`) | Runs `agy -p /usage --output-format …` (agy 1.1.11 or newer), which talks to `daily-cloudcode-pa.googleapis.com` | agy's own keyring Google login | Pools grouped by model family ("… Limit Remaining" suffix stripped) |
| **OpenCode Go** (`opencode-go/*`) | `opencode.ai/console/api/go/status`, `/console/api/billing/status`, `/_server?id=…` for workspaces, or `opencode.ai/zen/go/v1/usage` with an API key | Pasted cookie (must include `__Host-console_session`), API key, or OpenCode `/connect` key | Monthly window plus "Zen balance" |
| **Kimi** (`kimi/*`) | `GET <usage URL from config>/usages` | `<kimi home>/credentials/<token>.json` `access_token` | `usages.limit_month_total` → monthly |
| **MiniMax** (`minimax/*`) | `platform.minimax.io` or `minimaxi.com` + `/v1/api/openplatform/coding_plan/remains` | Cookie with `_token` / `minimax_group_id_v2`, or API key | `remains_time` / `weekly_remains_time` |
| **Grok** (`grok/*`) | `cli-chat-proxy.grok.com/v1/billing?format=credits` | `~/.grok/auth.json` (or `GROK_HOME`) | Weekly credits |
| **Cursor** (`cursor/*`) | `cursor.com/api/usage-summary`, `/api/dashboard/get-current-period-usage` (POST), legacy `/api/usage` | `WorkosCursorSessionToken` built from the OS keychain/keyring, the CLI's `auth.json`, or Cursor IDE's `state.vscdb` | Buckets "Cursor Models", "Other Models", "On-demand", plus a "Plan" monthly total |
| **Copilot** (`copilot/*`) | `gh api /copilot_internal/user`, or Copilot CLI's local cache | gh CLI or Copilot CLI login; warns if the two logins differ | Buckets AIC (premium interactions), Chat, Completions |
| **ZCode** (`zcode/*`) | `<api.z.ai or open.bigmodel.cn>/api/monitor/usage/quota/limit` | GLM Coding Plan API key | Windows; monthly is shown as "MCP" |
| **Muse** (`muse/*`) | `muse usage --json` (only if `muse --help` lists the command) | Muse CLI | Windows |
| **DeepSeek** (`deepseek/deepseek-fetcher.ts`) | `GET https://api.deepseek.com/user/balance` | API key | Prepaid balance (total, granted, topped up per currency) |

### Local token and cost analytics (Stats pane)
Each provider is opt-in. Scanning runs in a worker thread (`main/usage/scan-worker/*`) and rescans when the data is more than 5 min old or the worktree list changed (`main/usage/provider-lifecycle/usage-provider-store-lifecycle.ts`).

Sources:
- **Claude**: `~/.claude/projects/**/*.jsonl` and `~/.claude/transcripts`, for every Claude profile (`main/claude-usage/transcript-file-discovery.ts`).
- **Codex**: `<home>/sessions` rollouts for the Orca-managed, system and per-account Codex homes (`main/codex-usage/codex-session-file-discovery.ts`).
- **OpenCode**: `opencode.db` (SQLite) (`main/opencode-usage/*`).
- **Muse**: `session.jsonl`, with subagent usage folded into its session (`main/muse-usage/*`).

Caching: e.g. `<userData>/orca-claude-usage.json`, with optional gzip (`main/usage/cache/*`). Usage is tied to Orca worktrees by path (`main/usage/worktree-attribution/*`), which is what the "Orca worktrees only" scope filters on.

### Pricing tables (USD per 1M tokens)

**Claude** (`main/claude-usage/claude-model-pricing.ts`)
- Rates per model: input, output, cache read, 5-minute cache write, 1-hour cache write.
- Examples: opus-4-5 through 4-8 = 5 / 25 / 0.5 / 6.25 / 10; sonnet-4-x = 3 / 15 / 0.3 / 3.75 / 6; haiku-4-5 = 1 / 5 / 0.1 / 1.25 / 2. Fable, Mythos, Opus 5, Sonnet 5 and Haiku 5-5 are also listed.
- Long-context pricing: sonnet-4 and 4-5 above 200k tokens (6 / 22.5); haiku-5-5 above 100k. Applied to the whole turn.
- Unknown models stay unpriced, which produces the "excludes unpriced models" and "some model prices are unavailable" notes.

**Codex** (`main/codex-usage/codex-model-pricing.ts`, `codex-usage-cost-estimate.ts`)
- Rates: input, cached input, output.
- Covers gpt-5 through gpt-5.5-pro, gpt-5.6-sol/terra/luna, and gpt-6 / 6.1 / 6.2 variants.
- Long-context rates apply above 272k tokens.
- Cached input is subtracted from input before pricing.
- Reasoning-tier suffixes (`-high`, `(xhigh)`, …) are stripped before lookup.
- "Inferred pricing" means the event had no model, so the session's last known model was used (`codex-usage-record-parser.ts`).

---

## 5. Every user-visible capability

1. Bottom-left status-bar usage chips, one per provider, across 12 providers: Claude, Codex, Antigravity, OpenCode Go, Kimi, MiniMax, Grok, Cursor, Copilot, ZCode, Muse, DeepSeek.
2. Compact mode (default): one headline percentage per provider.
3. Detailed mode: every window, with a 48 px mini bar and time-to-reset labels.
4. Claude 5-hour, weekly and Fable (model-scoped) weekly windows.
5. Codex 5-hour and weekly windows, monthly seat cap, plan name and credit balance.
6. Monthly windows for OpenCode Go, Kimi, Cursor plan, Claude enterprise spend cap and ZCode MCP.
7. Named pools: Antigravity grouped model pools, Cursor pools, Copilot AIC / Chat / Completions.
8. Prepaid balance (DeepSeek), with multiple currencies.
9. Overage balance shown on the chip once a window is capped.
10. "Used" vs "Remaining" percent toggle, reachable from the popover, the provider card and Settings.
11. Live reset countdowns that update on minute or hour boundaries.
12. Responsive collapse through three chip sizes and a "+N" pill, keeping chips at 80% or more.
13. Custom template for chip text, with placeholders, optional `[…]` groups and a live preview.
14. Chip states: loading "···", "--", alert icon, calm "Updates when … runs", stale warning icon.
15. Refresh button that refreshes all providers and the inactive accounts on display.
16. Right-click menu to show or hide each provider, hidden when its CLI is missing.
17. Empty-state call to action "Configure usage tracking", with a hover card and a hide control.
18. One-time notices about the compact default and the "% used" default.
19. Usage popover: header, Used/Left toggle, Detailed/Compact switch, rows sorted by tightest limit.
20. Popover rows: plan label, soonest reset, per-window bars, status text, "Sign in" shortcut.
21. Footer links "Usage details & history" (Stats) and "Manage Accounts…".
22. Provider drill-in card: "Updated X ago", windows colored green / yellow / red at 80% and 90%, "resets in …".
23. Overage and credits section: spend versus limit with bar, balance, "Unlimited".
24. Multiple accounts: list every saved Claude, Codex and Antigravity account with its own usage gauge.
25. One-click account switching from the status bar, including host vs WSL runtime choice.
26. "Not checked", "Signed out" and "Usage unavailable" groupings; inline sign-in; "Add another account…".
27. Codex rate-limit reset credits: count, expiry, "Reset now" with a confirm dialog and "Don't ask again".
28. After a Codex account switch, a prompt to restart sessions still on the old account.
29. Usage shown for the host that owns the agents (remote SSH or paired host, WSL distro).
30. Claude polling on/off toggle, falling back to the statusline-only live feed.
31. Last good readings kept through errors (30 min, or 24 h for 429s), "Refresh failed — showing cached data".
32. Retry-After and exponential backoff on errors; polling paused while the window is unfocused.
33. Settings sections to enter usage credentials for MiniMax, OpenCode Go, ZCode, DeepSeek, Cursor, Copilot and Grok.
34. Stats & Usage: Orca stats (agents spawned, agent time, PRs created, tracking since).
35. Usage Overview: total tokens, estimated cost, active days, cache share, 42-day heatmap, token mix, provider cards.
36. Per-provider token analytics (Claude, Codex, OpenCode, Muse), opt-in, with scope and range filters.
37. Claude cache metrics: cache reuse rate and zero-cache-read turns.
38. Daily stacked token chart (last 10 days) with series toggles.
39. Breakdowns by model and by project (top 5), with "inferred pricing" flag and cost.
40. Recent sessions table.
41. API-equivalent cost estimates from built-in price tables (long-context aware); OpenCode uses its recorded cost.
42. Share usage card as an image or post to X.
43. Grok weekly credits pane.
44. Stats for a remote host.
45. In-chat usage-limit card: "limit hit", out-of-quota-until time, all-accounts-out, Continue, switch account, hand off, copy error.
46. Auto-continue at reset (default on, sends a fixed message, can be cancelled), plus its Settings toggle.
47. Limit detection from Claude, Codex and ACP agent errors, with reset-time parsing.
48. `/usage` "Codex usage" modal for the chat's account.
49. Context-window ring with a breakdown; `/context` command.
50. Bot and sidebar usage-limit marks and badges ("Usage limit reached", "Resumes …").
51. Mobile Accounts screen with usage, account switching, Codex reset, and a `/usage` sheet.
52. Opt-in telemetry of daily token totals.

Not present: proactive near-limit desktop notifications or toasts, and per-provider template overrides in the Settings UI (the setting exists, the editor doesn't). A polling-interval setting doesn't exist either; the 15 minutes is fixed.