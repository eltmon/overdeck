# Critique pass (PAN-6036 WI-11)

Checklist critique of the whole browser mockup, run after every scene had
landed and `node docs/design/browser/tools/smoke.mjs` passed 50/50 with no
pending markers. Method: the four greps of point 1; a scripted sweep that
loaded every catalog state under each OS control and searched the rendered
text, `title` and `aria-label` attributes; a scan for clickable elements with
no `data-go`, `data-toast` or `data-control`; overflow measurements at
`width=narrow`; and screenshots of every state (light) plus the dark-theme
states of point 7, each read by eye.

Each finding names its state id and its disposition: **fixed** (changed in
this pass) or **kept** (left as is, with the reason).

## 1. Forbidden patterns

All four greps print nothing after this pass.

- `design.palette`, `design.region`, `design.grab-copied`, `design.draw`
  (scenes/design-mode.js): the `slate` grep matched `translateX(-50%)`, used
  to center the palette, hint, held-pick row and draw bar. **Fixed**: those
  elements are now centered with `left: 0; right: 0; width: fit-content;
  margin: 0 auto`, so no rule contains "translate".
- All states: no `font-weight` of 700 or more, no pill radius and no hex color
  outside tokens.css. Weight 600 appears only on headings (modal, popover,
  tray and settings titles); the display tokens' heavier weights appear only
  through `.display-lg` on the Home title (`entry.project-home`). **Kept**.
- `entry.conversation` (project marks) and `design.tray` (note pins): both used
  weight 600 on non-heading marks. **Fixed**: now 500.

## 2. Signal colors (D-10)

- All states with a running agent or conversation (`entry.*`, `pane.*`,
  `send.popover`): running dots, "running" labels, the agent tab badge, the
  agent strip and the agent cursor are blue (`--state-live` / `--info`). The
  sweep found no green on anything running. **Kept**: correct.
- `design.tray`: each note row showed two colored marks, the `--ring` pin and
  a `--ring`-tinted target chip. **Fixed**: target chips inside the tray are
  neutral, and the pin is the row's one colored mark.
- `import.done`: the sweep flagged emerald on the done notice's check icon and
  border. **Kept**: D-10 assigns emerald to "import done".
- `pane.load-failed`, `pane.cert-error`: one failure line each, marked with a
  `--destructive` rule and set in `--destructive-foreground` text, which reads
  4.5:1 or better where plain `--destructive` text would not. **Kept**: one
  signal, readable.
- `pane.page` and every state that draws the sample page: the page's Pending,
  Paid and Shipped labels are colored. **Kept**: they are the sample site's own
  content, drawn with `--site-*` tokens, not Overdeck signals.

## 3. Terminology

- All states: the sweep found no "annotation" in rendered text, titles or
  labels. The UI says "note" throughout (Notes tray, Add note, "3 notes from
  the browser"). **Kept**.
- `settings.browser`: the Engine section said "The engine runs headless…" and
  "use the engine pan browser setup installed". **Fixed**: both now say
  "browser engine", matching `pane.engine-missing` and the new-tab status line.
- "Design Mode", "Send … to", "profile", "Import cookies" and "Take control"
  are used the same way in every state that shows them. **Kept**.

## 4. A way back, and every clickable does something

- All 50 states render at least one `data-go`, and each non-start state has a
  Close, Cancel, Done, Back, Escape target or the conversation's Stage tab.
  **Kept**.
- `design.palette` and the other `design.*` states: the sample page's own links
  and buttons carry no `data-go` in Design Mode. **Kept**: that is the point of
  Design Mode (a click selects), and transparent hit boxes over each target
  carry the navigation.
- `design.draw` (the pressed Arrow tool and red swatch) and the selected
  segment in every segmented control: no action on click. **Kept**: they are
  the current selection.
- `send.composer-chip` (the note chip), `profiles.new` (the radio buttons),
  the tab right-click menu (`pane.page`) and the jump list: these open or
  change local UI rather than a catalog state. **Kept**: they are interactions
  inside one state; each is described in SPEC.md.
- `import.progress`: in the earlier sweep, toasts raised by the previous state
  were still on screen after navigation. **Fixed**: app.js clears toasts when a
  state renders, then shows the navigation's own toast, if it has one.

## 5. Copy

- All states: the sweep found no "Orca" or "t3code" in rendered text. Copy is
  sentence case and written for this mockup; the catalogs were read for
  behavior only. **Kept**.
- `pane.prompt-dialog`: the PRD's text "Delete order #1042?" renders as
  "Delete order 1042?". **Kept**: the order ids carry no "#" anywhere, which
  keeps the hex-color grep of point 1 free of false matches.

## 6. Narrow width

- `pane.page`, `design.palette` at `width=narrow`: the pane's `scrollWidth`
  equals its `clientWidth` (520 px). Zoom, viewport size and Design Mode fold
  into the toolbar ⋯ menu (`pane.menu`), and Region, Draw and Erase fold into
  the palette's ⋯. **Kept**.
- `design.selected`, `design.style` at `width=narrow`: the note editor's
  footer was 24 px wider than the pane. **Fixed**: the footer wraps, and the
  intent and priority labels are narrower at this width.
- `design.draw` at `width=narrow`: the markup tool bar was 54 px wider than
  the pane. **Fixed**: it wraps onto two rows at this width.

## 7. Dark theme

- `pane.page`, `design.tray`, `settings.profiles` with `theme=dark`: frame,
  pane chrome, tray and settings tables use the dark Broadsheet tokens and read
  clearly. The sample page keeps its own light palette, as a real web page
  would. **Kept**.

## 8. Discoverability

- `entry.conversation`: the browser is one click away (the header's "Browser"
  button opens `pane.newtab`; with `engine=missing` it opens
  `pane.engine-missing`). **Kept**.
- `entry.project-home`: each running dev server is one click away in the
  Browser card (`pane.page`); the stopped `api :8080` opens `pane.load-failed`.
  **Kept**.
- The Stage More ▾ menu (`entry.stage-more`) and the command palette
  (`entry.palette`) also open the browser in one click. **Kept**.
