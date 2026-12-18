# PAN-4918 design notes (impeccable)

**Issue:** [PAN-4918](https://github.com/eltmon/overdeck/issues/4918) · **PRD:** `.pan/drafts/PAN-4918.md` (W1, W12, D-17)

## Setup and method

- `impeccable context --target src/dashboard/frontend/src/components/newConversation/NewConversationDialog.tsx`
  ran from the workspace root. It loaded `src/dashboard/frontend/PRODUCT.md` (Command Deck: calm
  under load, dense, consequences in complete sentences). No DESIGN.md exists, so the incumbent
  code-defined world is the visual authority; these are in-world refinements, so `new-work` was
  not entered. No PRODUCT.md or DESIGN.md was created.
- Mode: **Operate** for every surface. Ambition is precision and restraint; no new visual language.
- Brief source: the PRD decisions (D-7, D-8, D-6b, D-13, D-16) are already a confirmed brief, so
  shape ran without an interview round. Where impeccable wanted to change a decided point, the
  PRD and the Broadsheet style guide (`pan-style-guide`) win; each such case is under Conflicts.
- Inputs inspected: `NewConversationDialog.tsx` and its CSS module, `chat/FallbackModelNotice.tsx`,
  `Settings/anywhere/MachinesPanel.tsx`, `CommandDeck/LinkedConversationRow.tsx`,
  `CommandDeck/ConversationRow.tsx` (local archive menu item and confirm), and the filming
  screenshot `~/Projects/overdeck-anywhere-video/bug-evidence/harness_codex.png`.
- The OpenCode row label format (D-9, `{name} — {groupLabel}`) is fixed and was not reshaped.

## Shape

### New conversation dialog: Agent section

**Job.** The operator sets up one conversation and must not be able to create a pair that cannot
run. When the dialog changes a field on its own, the operator must see what changed and why, next
to the fields that changed.

**Layout.**

- Order of the Agent grid stays Model, Harness, Effort. The pairing note is a new grid cell placed
  directly after the Harness row and before Effort, in the field column (`grid-column: 2`), so it
  reads as a caption of the two fields it explains. Under the dialog's existing
  `@media (max-width: 600px)` rule, where the grid collapses to one column, the note spans the full
  row (`grid-column: 1 / -1`). The cell renders nothing when there is no note, so the grid gap does
  not leave an empty row.
- The note is one line that may wrap; it never truncates (model ids are long).
- The `FallbackModelNotice` card above the grid is unchanged. The pairing note is not a card: it
  is a caption, quieter than the fallback notice, because it reports a completed, reversible change.
- The blocked-Create message lives in the Modal `pinned` area, the same slot the create error uses,
  so it stays visible while the body scrolls and sits next to the disabled Create button. When a
  create error is shown, the error wins (D-8: `!pairFits && !error`).
- The Create button gets `aria-describedby` pointing at the blocked message while blocked, so a
  screen reader hears why the button is off. No tooltip on the disabled button (disabled buttons get
  no hover or focus in most browsers).
- No field gets a colored border or `aria-invalid`: the pinned message is the single signal.
- Model list order (D-6b): groups whose provider harness equals the selected harness come first; the
  rest keep their order. No extra header, divider or "recommended" label is added; the existing
  provider group headers carry it.

**Copy** (D-7 and D-8, kept; labels are the picker row label, else the raw id):

- Harness pick changed the model:
  `{HarnessLabel} can't run {oldModelLabel}, so the model is now {newModelLabel}.`
  Example: "Codex can't run Claude Fable 5, so the model is now GPT-6.3 Astra."
- Model pick changed the harness:
  `{newModelLabel} runs on {HarnessLabel}, so the harness is now {HarnessLabel}.`
  Example: "Claude Sonnet 5 — OpenCode Zen runs on OpenCode, so the harness is now OpenCode."
- Create blocked: `{HarnessLabel} can't run {modelLabel}. Pick another model or harness.`
  Example: "Codex can't run claude-fable-5. Pick another model or harness."

**Tokens.**

- Pairing note: `<p role="status" data-component="pairing-note">` with the existing `.hint` class
  (12px, line-height 1.5, `--muted-foreground`, prose face, weight 400) plus a new
  `.pairingNote` rule in `NewConversationDialog.module.css` that only sets the grid column (and
  the one-column override in the existing 600px media query). No icon, no color: an automatic,
  completed change is rest-state information, and blue would claim a machine is working.
- Blocked message: `<p role="status" data-component="pair-blocked">` with a new `.blocked` rule
  shaped exactly like the existing `.error` rule (margin 0, padding 9px 12px, radius 6px, 12.5px,
  line-height 1.5) but tinted with the warning signal at the 8% / 32% formula:
  `color: var(--warning-foreground)`, background `color-mix(in srgb, var(--warning) 8%,
  transparent)`, border `1px solid color-mix(in srgb, var(--warning) 32%, transparent)`. Amber
  because a human must act (pick a model or harness); red stays reserved for a failed create.
  `role="status"`, not `alert`: it can be present at open, and it is not a failure.
- Create disabled: the existing `.primaryButton:disabled` styling; nothing new.

**States.**

| State | Note | Pinned | Create |
| --- | --- | --- | --- |
| Pair fits, no automatic change | hidden | empty | on |
| Automatic change just made (D-4 / D-5 rules 1, 3) | shown | empty | on |
| Pair does not fit (stored at open, or D-5 rule 4, or D-4 with no default) | hidden or last note | blocked message | off |
| Create failed | unchanged | error (red) | on |
| Submitting | unchanged | Fly status line when Fly | off ("Creating…") |
| Model list not loaded | hidden | empty unless the provider is known by prefix (D-8) | per D-2 |

The note clears on the next manual model or harness pick and when the dialog closes (D-7).

### Settings → Anywhere → Machines: row first meta line

**Job.** The operator scans linked machines and must read each one's access level at a glance;
the route URL is secondary and is fully listed in the Routes panel.

**Layout** (D-16, kept): the first meta `<p>` becomes a one-line flex row,
`flex min-w-0 items-baseline gap-1`:

1. `via {kind} ·` — `shrink-0`;
2. the route URL — `min-w-0 truncate`, keeps `title={link.currentRoute}`;
3. `· {access label}` — `shrink-0 whitespace-nowrap`.

When there is no route, `no route in use` takes slot 1 (`shrink-0`) and slot 2 is absent; slot 3 is
unchanged. Only the URL ever ellipsizes. Keyboard and touch users who cannot hover the `title` get
the full URL from the row's Routes panel, which already lists every route untruncated.

**Copy.** Unchanged: "via {kind} · {url} · Operator-level" / "· Agent-fenced", "no route in use".
The `·` separators stay inside the fixed spans so the gap never strands a dot at a line edge.

**Tokens.** Unchanged from the incumbent row: the line inherits `text-[13px] leading-relaxed
text-muted-foreground`; the URL keeps `font-mono text-xs text-body-foreground` (a technical
identifier, so mono is correct). The access label is prose (no font class).

### Linked conversation row menu

**Job.** From the viewer, the operator can end and archive a conversation that runs on another
machine, and can tell from the menu that this acts on that machine.

**Layout** (D-13, kept): Copy link · separator · **Archive** · Hide this machine.

- Archive uses the existing `MenuItemButton destructive` with the lucide `Archive` 14px icon,
  matching the local row's Archive item exactly, so one action looks the same everywhere.
- Pending: the `Loader2` icon with `conversationWorkingSpinner` and the label "Archiving…", item
  disabled (same as the local row).
- Owner offline (`isOfflineLinked(conv)`): the item stays in the menu, disabled, with
  `title="{machine} is offline"`. It is not hidden, so the operator learns the action exists and why
  it is off. The row itself already shows offline state (muted title, hollow dot, offline metadata),
  so the reason is also visible without hovering.

**Copy.** Item label "Archive" (no machine name: the row's machine chip already says where it
runs, and the confirmation names the machine before anything happens).

**Tokens.** Only existing ones: `MenuItemButton` destructive variant (red text is the one
destructive action in the menu, which the style guide allows), `MenuSeparator`.

### Linked Archive confirmation

**Job.** Confirm a destructive action whose effect lands on another machine; the operator must not
think it only hides the row here.

**Layout.** The existing `useConfirm` dialog, `variant: 'destructive'`; no new component.

**Copy** (D-13, kept), with `{machine}` = `chipMachineLabel(conv.machineLabel ?? 'another machine')`
(drops `.local`):

- Title: `Archive conversation on {machine}` (sentence case, no question mark, like the local
  "Archive conversation").
- Message: `Archive "{title}" on {machine}? This ends the session on {machine} and moves it to that
  machine's archive.`
- Buttons: confirm "Archive", cancel "Cancel" (as the local confirmation).

Naming the machine twice in the message is deliberate: the first names where, the second names
whose session ends.

**Tokens.** The confirm dialog's existing destructive styling. Favorited rows are never linked, so
there is no favorite variant.

## Conflicts

Alternatives considered during the shape pass and rejected, and why (the shape pass ran without an
interview round, so these are the alternatives weighed while shaping, not output of a separate run):

- **Agent section — mark the mismatched field with an amber border or `aria-invalid`.** Rejected:
  the style guide allows one colored signal per context, and the pinned blocked message is that
  signal. D-8 places the explanation in the pinned area only.
- **Agent section — dim or disable model rows the selected harness cannot run.** Rejected: D-5 makes
  picking such a row move the harness instead of refusing it, and the non-goals keep
  policy-blocked harness options inert as they are (PAN-2528). Dimming would hide valid picks.
- **Agent section — a "Runs on {harness}" eyebrow or divider above the reordered groups.** Rejected:
  D-6b is a plain stable sort; the provider group headers already name each group, and an extra
  label adds a new pattern to the shared `ModelSelect`.
- **Agent section — an info icon or blue tint on the pairing note.** Rejected by the style guide:
  blue means a machine is working, and an icon would make the caption compete with the
  `FallbackModelNotice` card. The note stays muted text.
- **Agent section — shorten the note to "Model changed to {newModelLabel}."** Rejected: D-7 requires
  the note to name the harness and say why (both models and the harness), and PRODUCT.md asks for
  consequences in complete sentences.
- **Agent section — red (`.error`) styling for the blocked-Create message.** Rejected by the style
  guide's signal table: nothing failed; a human must pick, which is amber.
- **Machines row — put the access label first ("Operator-level · via lan · url").** Rejected: D-16
  fixes the order (route, then access) and only changes which part may shrink; moving it would
  also change the inbound-row pattern that reads the same way.
- **Machines row — let the line wrap instead of ellipsizing the URL.** Rejected: D-16 keeps the row
  one line per fact, and the full URL is in the title and the Routes panel.
- **Linked row menu — move Archive to the bottom, after Hide this machine, to match the local
  row where Archive is last.** Rejected: D-13 places Archive after Copy link's separator and before
  Hide this machine. The destructive styling still sets it apart.
- **Linked row menu — label the item "Archive on {machine}".** Rejected: D-13 names the machine in
  the confirmation, not the item; the row's machine chip already shows it, and a long machine
  label would widen the menu.
- **Archive confirmation — add "You can restore it from that machine's archive."** Rejected:
  refinement must not add claims the PRD does not make; D-13 fixes the message.

Observations outside this issue's scope (not changed, recorded for a follow-up):

- `MachinesPanel.tsx` `LinkStateBadge` classes use `bg-warning/8 border-warning/32`, which emit no
  CSS on `var()`-based tokens (PAN-6328); the named `badge-bg-*`/`badge-border-*` classes are the fix.
- The inbound-token row in `MachinesPanel.tsx` puts the access label mid-line inside one
  `truncate` paragraph ("fingerprint · access · last used"), the same shape as finding 4. A long
  fingerprint is fixed-length, so it does not cut today.

## Polish

Method: impeccable `critique` (mode Operate) with its two isolated assessments, run as separate
sub-agents: A, a design review of the source, the branch diff and real screenshots of the built
dashboard (the two-machine smoke held, 1600x900, dark, isolated Playwright browser); B, the
`impeccable detect` CLI scan plus the in-page detector overlay. A scored the four surfaces 29/40
(Nielsen heuristics). B found nothing on the lines this branch changed: the CLI scan of the four
changed `.tsx` files and of `components/newConversation` and `components/Settings/anywhere` was
clean, and the overlay's findings on the dialog and on Settings were all in unchanged code. Then
`polish` applied the accepted fixes below, plus a `pan-style-guide` check (no bold outside its
tier, no pill badges, amber only where a human must act, red only on the one destructive item, no
opacity utilities on `var()` colors in the changed lines).

Applied:

- Linked row menu: the disabled Archive item's offline reason ("<machine> is offline") was
  unreachable, because a disabled menu item takes no pointer events, so its tooltip never showed.
  The item now sits in a wrapper that carries the same title, so hovering shows the reason
  (`src/dashboard/frontend/src/components/CommandDeck/LinkedConversationRow.tsx`).
- Machines row: the access label inherited the muted tone while the route URL used the brighter
  `text-body-foreground`, the opposite of the brief, which makes the access level the at-a-glance
  fact. The access label now uses `text-body-foreground` too, a neutral token, so no color signal
  is added (`src/dashboard/frontend/src/components/Settings/anywhere/MachinesPanel.tsx`).

Rejected:

- Agent section: one always-mounted, visually hidden live region instead of `role="status"` on
  the visible pairing note and blocked message. D-7 fixes the note as a `role="status"` paragraph,
  and the dialog's incumbent create error mounts its `role="alert"` paragraph the same way; the
  change belongs to the shared dialog pattern, not to this issue.
- Agent section: `aria-disabled` on Create instead of `disabled`, so its `aria-describedby` is
  reachable by keyboard. D-8 makes Create disabled while the pair cannot run, and no request may be
  sent; the blocked message stays visible next to the button.
- Agent section: pull the pairing note 6 px closer to the Harness field (`margin-top: -6px`). The
  fix lives in `NewConversationDialog.module.css`, which is not in this plan's files list; W12
  allows fixes only in files already in the plan.
- Agent section: shorten the OpenCode pairing note ("Claude Sonnet 5 — OpenCode Zen runs on
  OpenCode, so the harness is now OpenCode." repeats OpenCode). D-7 fixes the copy and D-9 fixes
  the row label it quotes.
- Linked row menu: put Archive last, as on a local row. D-13 places it before Hide this machine.

Observed, outside this issue's files (not changed):

- The shared `ModelSelect` shows an amber cost-warning triangle in the Model field, which sits
  next to the amber blocked message in the blocked state and can read as a second amber signal.
- The primary button (Create, Pair a device) measures 4.4:1, white on the brand blue, just under
  4.5:1; a design-system matter.
- `CommandDeck/styles/command-deck.module.css` has five side-tab borders and one bounce easing
  flagged by the detector; none are used by the changed rows.

## Browser verification

Setup (D-19): `npm run build`, then `node scripts/anywhere/two-machine-smoke.mjs --hold` (every
smoke step passed, `archive-linked` and `opencode` included). An isolated Playwright Chromium, a
new browser context per flow (its own profile, never another agent's session), 1600x900, dark
theme, signed in to machine A (port 3041) with the `overdeck_session` cookie derived from A's
internal token. Machine B (3042) is linked to A. Screenshots are in `.tmp/pan-4918-verify/`
(gitignored).

| Finding | Screenshot | What it shows | Result |
| --- | --- | --- | --- |
| 1 Harness/model mismatch | `finding-1-codex-pairing.png` | Claude Opus 5.5 on Claude Code, then Codex picked: the model becomes GPT-6.3 Astra, the note reads "Codex can't run Claude Opus 5.5 (1M context), so the model is now GPT-6.3 Astra (272K context).", and the footer reads `gpt-6.3-astra · Codex · high · No project`. | pass |
| 2 OpenCode rows | `finding-2-model-list-claude-code.png`, `finding-2-opencode-rows.png` | With Claude Code selected the list opens on the Anthropic group; the OpenCode Zen and Go groups come last, with rows "Claude Sonnet 5 — OpenCode Zen" and "Kimi K3 — OpenCode Go" (from the smoke's fake `opencode` CLI). | pass |
| 3 Machine chip wrap | `finding-3-header-chip.png` | The linked conversation header shows "on eltmon-z790" on one line (chip height 20.5 px) with the full label in its title. Per the D-19 checkpoint: `pan machines` has no rename verb, so the long `Edwards-MacBook-Air.local` label is proven by the `machine-chip-test` DOM test, and this screenshot uses the smoke's own label. | pass |
| 4 Machines row | `finding-4-machines-row.png`, `finding-4-narrow.png` (crops: `*-crop.png`) | At 1000x900 the route URL ends in an ellipsis and "· Operator-level" renders whole (measured: URL `scrollWidth > clientWidth`, access label not clipped); at 1600 nothing is clipped. The smoke's loopback route is short, so the browser replaced the `/api/machines` answer's current route with a 60-character URL before rendering. | pass |
| 5 Pull here turn state | `finding-5-pull-here.png` | Pull here on the non-working linked conversation shows the plain pull ("This machine becomes the owner…"), with no "running a turn" text. A real usage limit cannot be produced in the smoke; the usage-limit case is proven by the `usage-limit-not-working` tests (`conversation-list-usage-limit-working.test.ts`). | pass |
| 6 Linked archive | `finding-6-menu.png`, `finding-6-confirm.png`, `finding-6-list-after.png` | The linked row menu reads Copy link, Archive, Hide this machine; the confirmation is titled "Archive conversation on eltmon-z790" and names the machine in its message; after confirming, the list no longer shows the row (the toast reads "Archived …"), and B's archived list holds `smoke-desk`. Both smoke machines run on this host, so both are named eltmon-z790. | pass |

