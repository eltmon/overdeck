# PAN-6564 — Conversation row design brief (impeccable `shape`)

> **Superseded in part by PAN-7110.** The thread row (`ConversationRowContent`, `.pan/drafts/PAN-7110.md` WI-6) replaces the four-slot meta grid with a flowing meta line, and moves the model from line 1 to the right end of line 2. The status table and the colour rules below still hold.

This brief is the output of the impeccable `shape` pass on the left-column conversation row (`src/dashboard/frontend/src/components/CommandDeck/ConversationRow.tsx`). It fixes the numbers the implementation items (WI-4, WI-5, WI-6) use. It contains no code. The PRD is [`.pan/drafts/pan-6564.md`](../../.pan/drafts/pan-6564.md).

## Inputs

- **Brief:** PRD §4 (row anatomy, the slot table in §4.2, the status table in §4.3, invariants I1–I6, the model label rules in §4.5 and the harness glyph rules in §4.6), plus PRD §0 (the operator's comments: no mockup step, verify in a real browser, run impeccable).
- **Style law:** the Broadsheet style guide (`pan-style-guide` skill). Amber means a human must act, blue means a machine is working, emerald means an outcome, red means broken, cyan is for money only, and everything else is neutral. A row carries at most one coloured signal at rest.
- **Product context:** `impeccable context --target …/ConversationRow.tsx` loaded `src/dashboard/frontend/PRODUCT.md` (the Command Deck product record). No `DESIGN.md` and no surface brief exist. The context reported an undocumented incumbent visual world, so this pass extends that world and does not invent a new one.
- **Mode:** Operate. The visitor is an operator scanning many rows to find the one that needs them. Scanability and column alignment outrank expression.
- **Discovery interview:** impeccable's `shape` asks a round of discovery questions. This pass did not open a question modal. The PRD's §0 and §4 are the operator's confirmed answers (purpose, users, content ranges, states, constraints), and the role rules reserve operator modals for real decisions. The one open decision this pass found is listed under "Open decision" below.
- **Incumbent geometry** (read from the code at `e0f55e1f157`):
  - Left column: default 264px, minimum 240px (`frame/LeftColumn.tsx`), with a 1px right border.
  - The list's scrollbar is 6px wide (`index.css`, `::-webkit-scrollbar`).
  - The flat row has `padding: 4px 8px 4px 24px` and `gap: 6px` (`.conversationItem`). Hover, focus, favourite and open-menu states raise the right padding to 30px.
  - The settle box is an 11px icon. The status glyph is 12px (spinner, alerts, gauge) or a 7px dot. The project mark is 18px. It shows only on rows outside the per-project inbox groups in the All-projects view (`ConversationList.tsx`, `appendNodeRows(…, withMark)`).
  - `AwaitingInputIndicator` renders a 16px button (12px icon plus `p-0.5`).
  - The PR badge (`PullRequestBadge`) is a 10px icon, a 3px gap, the number in the body face, `px-1.5` padding and a 1px border.
- **Measurement method:** text widths were measured in headless Chromium (Playwright) at 10px. The body face is Geist Variable, loaded from `src/dashboard/frontend/public/fonts/Geist-Variable.woff2`. `--font-mono-ui` (`"SFMono-Regular", "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace`) resolved to this machine's fallback, **DejaVu Sans Mono**, which advances 6.02px per character. On macOS the stack resolves to SF Mono, which is about the same width (0.6em). Cost strings were produced with the real compact formatter rules (`packages/contracts/src/money.ts`: below $1,000 two decimals, from $1,000 `Intl` compact notation with two fraction digits).

### Measured widths (10px)

| Content | Face | Width |
| --- | --- | --- |
| `Needs you` / `yesterday` / `just now` / `Working` / `Limited` | body | 48.0 / 45.0 / 40.0 / 39.0 / 36.0 |
| `yesterday` / `just now` | mono | 54.2 / 48.2 |
| `44m`, `12h`, `59s` / `Mar 14` / `Mar 14, 2025` | mono | 18.1 / 36.1 / 72.3 |
| `+51 −5` / `+999 −9` (7 chars) / `+999 −99` | mono | 36.1 / 42.2 / 48.2 |
| `$12.34` / `$674.19` / `$1.23K` / `$12.35K` / `$123.46K` | mono | 36.1 / 42.2 / 36.1 / 42.2 / 48.2 |
| `Opus 5.5` / `GLM 5.2` / `Sonnet 5.5` / `GPT-5.6 Sol` | mono | 48.2 / 42.2 / 60.2 / 66.2 |
| `GPT-5.6 Terra` / `GPT-6.3 Astra` / `Gemini 4 Neon` / `Gemini 3.5 Flash Lite` | mono | 78.3 / 78.3 / 78.3 / 126.4 |
| PR badge `#719` / `#6564` / `#719 +1` / `#6564 +2` | body | 49.0 / 59.0 / 61.0 / 74.0 |

### Width budget at the 264px default

- Row content width: 264 − 1 (border) − 6 (scrollbar) − 24 − 8 (padding) = **225px**.
- Before the title column: settle box 11 + gap 6 + status box 12 + gap 6 = 35px. So the title column (`.conversationMain`, both lines) is **190px**.
- On a row that also shows the 18px project mark (plus its 6px gap), the title column is **166px**.
- On hover, the right padding grows by 22px and the action group (beside and kebab buttons) opens. Both lines shrink while the pointer is on the row. The invariants are asserted at rest.

## Decisions

Each value below has a one-line reason. WI-5 and WI-6 must use these values. Note that several differ from the PRD's starting values (48/48/44/4 and a 72px tag).

1. **`--conv-meta-activity: 50px`.** The widest activity word, `Needs you`, is 48.0px in the body face. 50px leaves 2px of slack, so subpixel rounding never adds an ellipsis. The PRD's 48px would sit exactly on the text width.
2. **Activity typography.** A time value that contains a digit (`44m`, `3h`, `Mar 14`) uses `font-mono-ui` with tabular numerals. The word values (`Needs you`, `Working`, `Limited`, `yesterday`, `just now`) use the body face. Reason: I6 assigns words to the body face, and `yesterday` in mono (54.2px) would overflow any track that still leaves room for the tail. Rule for the builder: mono when the text matches `/\d/`, body face otherwise.
3. **`--conv-meta-diff: 44px`** (widened to 50px by the polish pass; see "Critique and polish"). It fits seven mono characters (42.2px), which covers `+51 −5` and `+999 −9`. Larger diffs ellipsize. The DIFF tooltip carries the file count, and the conversation view carries the exact totals. A 50px track would fit eight characters but would take 6px from the tail, which is already short (see "Open decision").
4. **`--conv-meta-cost: 44px`.** Every USD value the compact formatter emits below $100K fits: `$674.19` and `$12.35K` are both 42.2px. Only `$123.46K` and above (48.2px) ellipsize, and the tooltip keeps the full value.
5. **`--conv-meta-gap: 4px`.** The columns already separate the values, so no `·` separator is drawn. Four pixels is the smallest gap that still reads as a column break between two mono values at 10px.
6. **COST is right-aligned in its track. ACTIVITY and DIFF are left-aligned.** Right-aligned tabular numerals put the decimal points of different rows in one column, which makes money scannable. ACTIVITY and DIFF start at the track's left edge, so each column has a clean left line.
7. **Provider tag label `max-width: 72px`.** AC-9 needs `GPT-5.6 Sol` (66.2px) untruncated, so the floor is 68px. I5 needs at least 96px of title at rest: 190 − 96 − 6 (gap) − 14 (glyph and its gap) = 74px, which is the ceiling. 72px sits inside that range. `GPT-5.6 Terra`, `GPT-6.3 Astra` and `Gemini 4 Neon` (78.3px) and `Gemini 3.5 Flash Lite` lose their last characters to an ellipsis. The tooltip has the full label and the raw id, as PRD §4.5 requires.
8. **Harness glyph: 11px, 3px gap before the label.** 11px matches the row's other line-1 icon (the settle box, `iconSize` 11 on flat rows), so line 1 keeps one icon size. On nested rows the glyph is 10px (`iconSize` 10). The glyph inherits `currentColor` from the muted tag and has no extra opacity, because `--muted-foreground` is already the quiet tone. A second dimming step would fail contrast in the light theme.
9. **A fixed status box.** The status slot is a fixed box: 12px on flat rows and 10px on nested rows (the spinner size), with the glyph centred and `overflow: visible`. Today the idle dot (7px) and the spinner (12px) give the title column different left edges, so the meta slots of an idle row and a working row would start 5px apart. That would fail AC-9's ±1px check. The 7px dot, the 12px spinner and the alert glyphs, and the 12px usage-limit gauge all fit inside the box. The 16px `AwaitingInputIndicator` button overflows the box by 2px on each side, into the 6px gaps, so the layout does not move and the button's hit area stays unchanged. That component itself does not change (it is a PRD non-goal).
10. **No hover or focus treatment on the provider tag.** The tag is information, not a control. It shows its tooltip on hover through `title` and takes no focus stop, so keyboard order stays the same as today (stop, settle, row, actions). Row hover stays the only hover signal.
11. **Accessible name of the provider tag.** The glyph is `aria-hidden`. The visible label is real text, and a visually hidden `Harness <name>,` prefix sits before it. A screen reader then reads "Harness Codex, GPT-5.5". Reason: `aria-label` on a role-less `<span>` is not reliably announced. The `title` keeps the full sentence from PRD §4.2 for pointer users.
12. **Tail chips.** The tail is `display: flex; gap: 4px; overflow: hidden`, in the PRD §4.2 order. The PR badge comes first.
13. **A date in another year shortens to month and year** (added during `meta-slots`). `formatRelativeTime` adds the year to a date outside the current year (`Mar 14, 2025`, 72.3px in mono), which would ellipsize in the 50px ACTIVITY track. From 1 January, every row idle for a week or more would be cut. The slot shows `Mar 2025` instead (8 mono characters, 48.2px), and the slot's tooltip keeps the full date (`Ended Mar 14, 2025`).

### Resulting geometry at 264px (no project mark, at rest)

- Line 1: provider tag ≤ 11 + 3 + 72 = 86px, gap 6px, title ≥ **98px** (I5 needs 96).
- Line 2 (after the polish pass widened DIFF to 50px): 50 + 50 + 44 + 3 × 4 = 156px of fixed tracks, so the tail is **34px** at the 190px budget. It measures 40px in headless Chromium, which draws no scrollbar (the list's `offsetWidth` equals its `clientWidth`).

### Decided: a compact PR mark in the tail (was an open decision)

The fixed tracks the values need (156px after polish) leave a 34px tail at the default width (40px without a scrollbar). The problem is not only the PR badge: every tail chip shares that space (schedule, owner, offline text, the stall text, `Spawn failed`, snooze), where on `main` they had whatever the line had left. The PR badge needs 49px (`#719`), 59px (`#6564`) or 61px (`#719 +1`). It is clipped at 264px, and a clipped badge can read as a wrong number (`#71`). Before the decision below, the browser check showed `#6564 +1` rendered as `#65` under the fade, and a `Spawn failed` chip cut to its first word. With the compact mark, it shows `#6564` whole (![tail at 264px with the compact PR mark](pan-6564-tail-light.png)). No track widths fix this without truncating a value:

- To show `#719` whole, the three tracks plus their gaps must total at most 141px. The values need at least 50 (activity) + 36 (`+51 −5`) + 36 (`$12.34`) + 12 = 134px, and then `$674.19` (the cost in the operator's own screenshot) and any 7-character diff become ellipsized.
- `#6564` (this repository's PR numbers) needs the tracks to total at most 131px. That is below the minimum above.

With the 156px tracks, the PR badge shows whole from a left-column width of **279px** for a 3-digit PR, **289px** for a 4-digit PR, **291px** for `#719 +1` and **304px** for `#6564 +2` (a 6px scrollbar assumed).

**Decision taken for implementation:** keep the value tracks at 50/44/44/4 (50/50/44/4 after polish). Values never ellipsize at common sizes, and the four columns line up, which is the issue's main request. Give the tail a fade over its last 8px (`mask-image: linear-gradient(to right, #000 calc(100% - 8px), transparent)`). CSS cannot detect overflow, so the mask is always on. It is invisible when the chips end before the edge, and when a chip is cut, it reads as cut, not as a shorter number. The PR badge stays clickable, and its tooltip and the conversation view carry the full number.

**Resolved by the operator (PAN-6564 review, decision od-a007d49e): compact PR mark.** In flat rows the PR badge renders as `#N` only, in its PAN-3822 tone's text colour and in `font-mono-ui`, with no icon, border or padding. `#6564` is 30.1px measured, so it fits the 34px tail whole. The `+N` count and the failing-checks mark move to its tooltip. Nested rows keep the full badge. The tail fade shrank from 8px to 4px so it never dims the mark's last digit. Later chips (schedule, owner, stall text) still clip at 264px. The screenshot above now shows the compact mark. The other options raised were The alternatives are (a) a wider default column (a PRD non-goal today), (b) moving the PR badge to line 1, which would conflict with I1's right-end provider tag and with I5, or (c) accepting a truncated cost or diff.

## Invariants kept

All six PRD invariants hold with the decisions above:

- **I1:** every flat and nested row renders the provider tag (glyph plus model label, or `—`) at the right end of the title line. Decisions 7, 8 and 11.
- **I2:** the meta grid's slot order is ACTIVITY → DIFF → COST → TAIL, and an empty slot keeps its track width. Decisions 1, 3, 4 and 5; the tracks are fixed `px` values, not `auto`.
- **I3:** at most one coloured signal per row at rest. The idle and ended glyphs are neutral, the harness glyph is monochrome `currentColor`, and the diff stat is muted. Only the status slot (live, needs-you, stuck) and the PR badge carry colour. Decision 8.
- **I4:** live is `--state-live` blue, and nothing in the row uses `--success` except for an outcome. This brief adds no colour.
- **I5:** at the 264px default, nothing overlaps, and the title keeps at least 96px on line 1 at rest (98px measured budget for inbox rows). Decisions 7 and 9. Rows that also show the project mark have a 166px title column, so their label caps at 48px (`.conversationProviderModelTight`, added after CodeRabbit review) and the title keeps 96px or more. `Opus 5.5` fits whole, and `GPT-5.6 Sol` ellipsizes on those rows. Nested rows let the branch chip shrink and keep at least 40px of title, so the provider tag at the end always fits. The browser check (WI-9) asserts I5 on inbox rows.
- **I6:** Broadsheet typography holds. `font-mono-ui` is used for data values (times with digits, diff, cost, model label) and the body face for words. No weight above 500 appears in the row, and there are no pill badges. Decision 2.

## Rejected

These are ideas the shape pass raised and then dropped, each with the invariant or measured constraint it breaks:

- **The PRD's starting widths `48/48/44` with a 4px gap.** `Needs you` (48.0px) sits exactly on a 48px track, so any rounding adds an ellipsis. The 34px tail the PRD expected for `#719` is really 38px after measurement, and it still cannot hold the 49px badge. Replaced by decisions 1, 3 and the open decision.
- **The full PRD tag range of 56–80px.** Below 68px, `GPT-5.6 Sol` truncates, which fails AC-9. Above 74px, the title drops under 96px at rest, which breaks I5.
- **Showing every activity value in `font-mono-ui`.** `yesterday` (54.2px) and `just now` (48.2px) would need a 56px track, which takes 6px more from the tail. This also breaks I6, because those values are words.
- **Brand-coloured harness glyphs** (the `HarnessLogo` colours). This breaks I3, because a second coloured signal would appear on every row.
- **An extra `opacity: 0.6` on the harness glyph**, as in t3code's `SidebarProviderStack`. On top of `--muted-foreground` (`#6b7280` on the white light-theme card), the glyph drops to about 2.3:1, below the 3:1 minimum for graphics. The muted tone alone de-emphasises it.
- **Green and red diff numbers** (`+51` green, `−5` red). This breaks I3; the diff stays muted (PRD R-4).
- **A `·` separator between meta slots.** The grid columns already separate the values. A separator would take 8–10px per track from a line that is already short.
- **Shrinking the tracks until the PR badge fits** (36/36 with a 3px gap). This truncates `$674.19` and 7-character diffs, and a truncated money value is worse than a cut chip. See "Open decision".
- **A focus stop or hover state on the provider tag.** The tag is not a control, so this would add a dead keyboard stop. Decision 10.

## Critique and polish

The critique ran on the shipped rows at the 264px default, in both themes. It followed impeccable's method, with two isolated assessments run as separate subagents:

- **Assessment A (design review)** used the source, the screenshots and the measured geometry. It scored 22/36 on Nielsen's heuristics (Acceptable), with User control marked n/a because this change adds no actions.
- **Assessment B (detector)** ran the CLI scan and an in-page overlay:
  - The CLI `detect` scan of `ConversationRow.tsx`, `ConversationStatusSlot.tsx`, `ConversationProviderTag.tsx` and `ConversationMetaLine.tsx` found nothing (exit 0).
  - The browser overlay flagged `undersized-ui-text` 49 times on the rows (10px text against an 11px floor) and found no overlap, occlusion or contrast failure on the rows.

No critique snapshot was written to `.impeccable/`, because the PRD rules out impeccable project files.

### Applied (each keeps I1–I6)

- **DIFF track widened from 44px to 50px.** Real rows such as `+365 −10` (8 mono characters, 48.2px) were cut, and a cut number reads as a different number. The track now fits 8 characters. The tail gives up the 6px: it was already too narrow for a whole PR badge (see "Open decision"), and it is now 40px at the 196px title column the browser measured, or 34px at the 190px budget with a 6px scrollbar.
- **The pane-slot chip uses `font-mono-ui` instead of `font-mono`.** `font-mono` (Geist Mono) is reserved for code. The pane number is chrome, so the change aligns it with I6.

### Rejected or deferred

- **Raise the meta line and model label from 10px to 11px** (detector, `undersized-ui-text` ×49). Breaks the width budget and with it I5. PRD §4.2 fixes the row's data at 10px, and the meta line was 10px on `main`. At 11px every mono value grows 10% (`$674.19` would need 46px, `Needs you` 53px), which takes the tail to zero, and the provider tag at 79px leaves the title under 96px. This is the operator's call together with the open decision on column width.
- **Give stalled, failed and offline rows an ACTIVITY word** (`Stalled`, `Failed`, `Offline`; Assessment A, P1). Conflicts with the plan: PRD WI-3 and `status-resolver.ac3` require `activityWord` to be null for error, stuck and offline, so these rows show the time. The red glyph's tooltip and accessible name carry the reason (`Spawn failed`, `Agent stalled`). This is raised to the operator.
- **Move the fork and stall badges ahead of the PR badge in the tail** (Assessment A, P1). Conflicts with PRD §4.2 and FR-7, which fix the tail order with the PR badge first (`meta-slots.ac2`). Raised to the operator, together with the item above.
- **Compact large diffs (`+1.4k −12`)** (Assessment A, P1). Changes the DIFF text format that PRD WI-6 fixes (`+{additions} −{deletions}`). Diffs of 10 or more characters (`+1367 −1197`) still ellipsize, and the tooltip carries the file count.
- **Truncate the model label at the start (`…6.3 Astra`)** (Assessment A, P2). PRD §4.5 fixes an end ellipsis and the full label in the tooltip.
- **A visible marker for uncommitted files** (Assessment A, P2). PRD FR-6 moves `N not committed` into the DIFF tooltip.
- **A different shape for ended dots** (Assessment A, P3). Judged already met: idle is a filled `--state-waiting` dot (warm grey) and ended is a hollow `--muted-foreground` ring, so fill and hue both differ, and the PRD §4.3 table fixes both glyphs.
- **Out of scope, noted for follow-up:**
  - `AwaitingInputIndicator`'s `<button>` sits inside the row `<button>`, which is invalid interactive nesting. This predates this change, and the component is a PRD non-goal.
  - The Pi harness glyph is heavier than the line-art glyphs. It comes from the shared branding set, which this issue does not change.
  - The conversations-section count badge is 4.4:1 (`.convTabCount`). It is outside the row.

## Impeccable

**Shape (WI-1):**

- The meta tracks were measured, not guessed: ACTIVITY 50px (`Needs you` is 48.0px), DIFF 44px, COST 44px (`$674.19` and `$12.35K` are 42.2px), 4px gaps, and no `·` separators.
- The provider tag label is capped at 72px. That fits `GPT-5.6 Sol` (66.2px) and keeps the title at 96px or more at rest. The harness glyph is 11px, monochrome, and its accessible name uses a hidden `Harness X,` prefix.
- A fixed-width status box (12px flat, 10px nested), so the title and every meta slot start at the same x on idle and working rows.
- COST is right-aligned with tabular numerals. Times with digits use `font-mono-ui`, and words use the body face.
- A date in another year shortens to `Mar 2025` in the ACTIVITY slot.
- An 8px fade on the tail, so a cut chip reads as cut.
- **Decided with the operator in review:** at 264px the tail is 34–40px, and the full PR badge (49–74px) was cut (`#6564` showed as `#65`). Flat rows now use a compact PR mark: `#6564` in its tone colour, `font-mono-ui`, 30px, no icon or border, with `+N` in the tooltip. The tail fade is 4px. Later chips such as schedule and stall text still clip at 264px.

**Critique and polish (WI-8):**

- The DIFF track was widened to 50px, because real 8-character diffs were cut.
- The pane-slot chip moved from `font-mono` to `font-mono-ui`.
- The CLI detector found nothing. The browser overlay found no overlap or contrast failure on the rows, and its only row finding is 10px text.

**Rejected** (details under "Critique and polish"): 11px row text (width budget, I5), ACTIVITY words for failed and stalled rows (`status-resolver.ac3`), a reordered tail (PRD §4.2), compact diffs, a start ellipsis on the model label and an uncommitted marker (each fixed by the PRD).

**For the operator:**

1. The PR badge does not fit at 264px.
2. Broken rows show their reason only on hover.
3. The row data stays at 10px, below the detector's 11px floor.

## Browser verification

Run on the branch frontend (Vite, proxied read-only to the local dashboard), in an isolated headless Chromium profile signed in with the dashboard session cookie, with `overdeck.ui.leftColumnWidth = 264`. The `/api/conversations` response was patched to prepend three fixture rows in the overdeck project. Every non-GET API request was aborted, so the check wrote nothing. Headless Chromium draws no scrollbar, so the title column measured 196px, not the 190px budget with the 6px scrollbar. Coordinates are CSS px from the viewport's left edge.

![Conversation rows, light theme](pan-6564-row-light.png) ![Conversation rows, dark theme](pan-6564-row-dark.png)

### Light theme

Resolved `--state-live` = `rgb(37, 99, 235)`, `--state-waiting` = `rgb(120, 113, 108)`.

| Row | Status (glyph colour / fill) | Title width | Tag left–right | Label (truncated?) | activity | diff | cost | tail |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code (`claude-opus-5-5`) | idle (rgb(120, 113, 108) / rgb(120, 113, 108)) | 127.8 | 192.8–255 | Opus 5.5 (no) | 59–109 | 113–163 | 167–211 | 215–255 |
| Codex (`gpt-5.6-sol`, +51 −5, $674.19) | idle (rgb(120, 113, 108) / rgb(120, 113, 108)) | 109.8 | 174.8–255 | GPT-5.6 Sol (no) | 59–109 | 113–163 | 167–211 | 215–255 |
| Pi (`glm-5.2`, working) | live (rgb(37, 99, 235) / none) | 133.8 | 198.8–255 | GLM 5.2 (no) | 59–109 | 113–163 | 167–211 | 215–255 |

### Dark theme

Resolved `--state-live` = `rgb(59, 130, 246)`, `--state-waiting` = `rgb(120, 113, 108)`.

| Row | Status (glyph colour / fill) | Title width | Tag left–right | Label (truncated?) | activity | diff | cost | tail |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code (`claude-opus-5-5`) | idle (rgb(120, 113, 108) / rgb(120, 113, 108)) | 127.8 | 192.8–255 | Opus 5.5 (no) | 59–109 | 113–163 | 167–211 | 215–255 |
| Codex (`gpt-5.6-sol`, +51 −5, $674.19) | idle (rgb(120, 113, 108) / rgb(120, 113, 108)) | 109.8 | 174.8–255 | GPT-5.6 Sol (no) | 59–109 | 113–163 | 167–211 | 215–255 |
| Pi (`glm-5.2`, working) | live (rgb(59, 130, 246) / none) | 133.8 | 198.8–255 | GLM 5.2 (no) | 59–109 | 113–163 | 167–211 | 215–255 |

**Result:**

- Every `[data-meta-slot]` has the same `left` on all three rows (activity 59, diff 113, cost 167, tail 215), and every provider tag ends at `right` 255. The ±1px tolerance is met with 0px spread.
- No tag overlaps its title, and the narrowest title is 109.8px (≥ 96px).
- The three model labels render whole (`scrollWidth <= clientWidth`).
- The working Pi row's glyph computes to `--state-live` in both themes. The idle dots compute fill and stroke `--state-waiting`.
- I5 is checked here on inbox rows, which carry no project mark (see "Invariants kept").

## Review corrections

- **Status row 1 covers every in-flight fork status.** PRD §4.3 row 1 listed only `summarizing`, `spawning` and `injecting`. The server also writes `handoff` while it writes a handoff document, and the session does not exist yet during that time, so such a row resolved to `Ended`. Row 1 now reads "`forkStatus` set and not `failed`", the same rule the list, the lifecycle sweeper and the row's fork badge use. The fork badge labels `handoff` as `Handing off...`. The status slot now picks its glyph from a `variant` field on the resolver's result instead of comparing label text.
- **The tail and the PR badge.** The operator chose the compact PR mark. See "Decided: a compact PR mark in the tail".
