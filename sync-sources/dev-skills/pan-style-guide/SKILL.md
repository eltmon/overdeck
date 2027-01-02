---
name: pan-style-guide
description: >
  Overdeck dashboard UI style guide — canonical typography, color-signal
  semantics, badge formula, and color-restraint rules for all eight themes.
  Use whenever writing, reviewing,
  or mocking up dashboard frontend UI (components, badges, colors, fonts,
  status indicators, kanban cards, tree rows). Prevents the common
  violations: Inter as a font, bold/semibold outside its weight tier, pill
  badges, decorative color, green "running" agents, cyan misuse.
triggers:
  - dashboard UI
  - frontend component
  - style guide
  - color system
  - badge
  - status indicator
  - mockup
  - kanban card
  - design tokens
  - list row
  - switch
allowed-tools:
  - Read
  - Bash
---

# Overdeck Style Guide (dev skill)

## Sources of truth — read in this order

1. **The law:** `design/style-guide/STYLE-GUIDE.md` (v2.0) — typography canon
   for the dashboard, color system, surfaces, radius/spacing scales, component
   specs, forbidden patterns. Everything below is a distillation; when in
   doubt, the guide wins.
2. **Visual reference:** `design/style-guide/mockups/system-map.html` — the
   PAN-1148 unified-redesign system map; open in a browser. Section
   **05 · Color discipline** is the signal-color table as live swatches;
   sections 02–03 show the surfaces and shared primitives composed. For the
   Broadsheet-specific vocabulary (display scale, chips, soft cards, keycap
   CTAs, dot-metadata lines), see
   `design/style-guide/mockups/style-guide-v2.html` — the working prototype
   the theme-scoped tokens and pattern recipes were ported from.
3. **Written tightening:** `docs/prds/planned/pan-dashboard-unified-redesign.md`
   §4.5 ("Color & Style Discipline") — the PAN-1148 "Always means / Never used
   for" table now folded into the guide.
4. **Tokens:** `src/dashboard/frontend/src/index.css` — the unscoped
   `:root`/`.dark` blocks (Ledger's untouched default), `@font-face`
   declarations, theme font tokens, the `.display-xl`/`.display-lg`/
   `.eyebrow` Broadsheet utilities, and, after `.dark` closes, the PAN-3706
   four-scope region carrying every color/surface/border/shadow/radius/
   type/motion token plus the `.chip`/`.soft-card`/`.large-cta`/`.keycap`/
   `.dot-metadata` component patterns, plus the grouped-list and switch-track
   classes `.list-group-bar`/`.list-row`/`.list-meta`/`.switch-track-on`/
   `.switch-track-locked` — and `src/dashboard/frontend/
   tailwind.config.js` (`boxShadow`, `fontFamily.mono-ui`, and the
   `safelist` entries for classes not yet consumed by any `.tsx` file).
   Conformance is exercised by `tests/e2e/browser/styleguide-conformance.slow.test.ts`.

## Dashboard themes

Overdeck offers eight themes through the `ui.theme` setting
(`~/.overdeck/config.yaml`, default `broadsheet`) and a `data-theme` attribute
on `<html>` (independent of the `.dark` class, which carries light/dark
color-scheme — the two axes never interact). **Ledger** is the pre-PAN-3410
style — DM Sans, flat `font-medium` cap, cool blue-gray neutrals, no display
tier — now frozen: bug fixes only, never new patterns. **Broadsheet** is the
active theme: Geist/Geist Mono, a tiered weight system, a display scale, and
the new component vocabulary below — plus, as of PAN-3706, its own warm
neutral color ramp, stepped surfaces, opaque borders, a shadow/elevation
scale, a smaller base radius, 13px/1.6 body type, and an ambient-wash
background in place of Ledger's noise film. Before PAN-3706 the color/
surface/elevation/radius/texture system was accidentally shared between both
themes (a font-only migration); it is not anymore — see "Color, surface, and
elevation now differ by theme" below.

**Blueprint** (PAN-7134) is Broadsheet's type, sizes and patterns with the
colors of the xBRIEF viewer: navy header, white page, blue-gray navigation,
teal actions, mint selection. Its values are in `src/dashboard/frontend/src/
themes/blueprint.css`; the list of themes is `packages/contracts/src/
design-language.ts`. Two rules follow from it for every component, also when
you test in Broadsheet, where a mistake is invisible:

1. **The action color is teal there, and blue means only "a machine is
   working".** Buttons, links, focus rings, switches and plain loading
   spinners use `--primary`. Running dots, live spinners and In Progress
   accents use `--activity` (`bg-activity`, `text-activity`,
   `badge-bg-activity`).
2. **"Done" is leaf green there instead of emerald.** Text on a solid
   signal color reads its ink, such as `var(--success-ink, <your literal>)`;
   `bg-destructive text-destructive-foreground` and its like already do.

| Role | Write | Never |
|---|---|---|
| Navigation surface (left column, tab bar) | `--nav` / `bg-nav` | `--nav` on a page card |
| Top bar and phone headers | `bg-chrome border-chrome-border` on the bar, `.chrome-control` on each trigger or leaf | `.chrome-control` on an element that contains a menu |
| Selected navigation row | `.selected-row` (with rail), `.selected-fill` (without), or `var(--selection, <today's value>)` in a CSS module | A status color for a selection |

A change to a recorded element of Ledger or Broadsheet fails
`tests/pan-7134-theme-parity.spec.ts`. If you meant it, build and record again:
`PAN_7134_WRITE=1 npx playwright test tests/pan-7134-theme-parity.spec.ts`,
then commit `docs/design/pan-7134/look-baseline.json`.

**The theme rule for new surfaces:** author against the Broadsheet
vocabulary (`.display-xl`, `.display-lg`, `.eyebrow`, chips, soft cards,
keycap CTAs, dot-metadata lines) using the class names as given. Never write
`if (theme === 'broadsheet')` or any other conditional-markup branch. This is
not optional — a component that branches on theme is a style-guide violation
regardless of which theme it produces correct output for.

Only three of those classes actually have a Ledger-safe fallback — they
resolve to a scaled-down value at `:root` instead of being conditionally
rendered, so a surface built from them degrades in scale and texture under
Ledger but never breaks:

| Broadsheet class | Ledger-safe fallback |
|---|---|
| `.display-xl` | `text-xl font-medium` |
| `.display-lg` | `text-lg font-medium` |
| `.eyebrow` | `text-xs uppercase tracking-wider font-medium` |

Chips, soft cards, keycap CTAs, and dot-metadata lines have **no** Ledger
fallback — no `:root` or `[data-theme="ledger"]` rule exists for them at all.
This is authoring discipline, not a CSS or runtime guard: nothing detects or
blocks their use under Ledger, they would just render unstyled (bare Tailwind
utilities, no theming) if reached while Ledger is active. A component built
with them is a Broadsheet-only component by construction; don't reach for
them on a surface that must still render under Ledger.

## Color, surface, and elevation now differ by theme (PAN-3706)

The color system is no longer identical between themes (it was, pre-PAN-3706
— see guide §2/§4). `:root`/`.dark` in `index.css` stay the untouched Ledger
default; Broadsheet's real values live in a later region that overrides them
per the selector rules below. What's still shared: signal-color
*semantics* (what `--destructive`/`--warning`/etc. mean) and the badge tint
*formula* (8%/32%). What now differs: the neutral ramp (warm HSL vs cool
gray), `--background`/`--card`/`--popover` step apart under Broadsheet
instead of collapsing to one flat color, `--border`/`--input` are opaque
under Broadsheet instead of near-invisible `color-mix()`, `--radius` itself
(10px Ledger / 6px Broadsheet — not just the badge tier), a role-named
`--shadow-sm/md/lg/xl/card/floating/overlay` scale that actually resolves to
something visible on dark surfaces, body type (13px/1.6/antialiased under
Broadsheet vs. browser default under Ledger), and the background treatment
(Ledger keeps the fractal-noise film; Broadsheet swaps it for an ambient
corner wash via a new `--wash` token — not a retargeted `--accent`, which
stays the hover-surface token in both themes). New tokens: `--primary-ink`
(text-safe accent), `--body-foreground`/`--faint-foreground` (rounding
`--foreground`/`--muted-foreground` out to a ramp; faint equals muted since PAN-8430), `--wash`,
`--surface-overlay`/`--surface-overlay-field`/`--border-overlay`/`--overlay-scrim`
(PAN-4755 — the modal panel's own surface/field/border/scrim, lighter than
`--background` in both modes and never the same values as
`--popover`/`--card`; modal dialogs build on `components/shared/Modal.tsx`,
never hand-roll a backdrop or read `--popover` for a dialog panel), a
`--type-size-*`/`--type-leading-*`/`--type-tracking-*` vocabulary (defined,
not yet adopted by components), and `--ease-*`/`--duration-*` motion tokens
(same — defined, not yet wired into existing animations). `--font-mono-ui`
splits UI-chrome monospace (IDs, timestamps, measurements) from `--font-mono`
(code + the eyebrow exception) — Ledger resolves both to the same SF Mono
stack, Broadsheet gives UI-mono a tighter system stack instead of Geist
Mono's code-tuned metrics.

**Theme selectors.** Define each new theme-varying token in all eight light
scopes under `src/dashboard/frontend/src/`, then override it wherever dark
mode differs. Keep these files in the import order used by `main.tsx`.

- `index.css` covers Ledger and Broadsheet after the unscoped defaults.
- `themes/blueprint.css` covers Blueprint.
- `themes/studio.css` covers Graphite, Iris, Kelp, Kiln and Rosewood. Group
  shared values and put palette differences in each theme's own selectors.

Same-element (`.dark[data-theme=...]`) matches `<html>` itself; descendant
(`.dark [data-theme=...]`) matches a nested Appearance-picker specimen —
both are required or a nested specimen inherits the wrong theme. For a
non-color-token rule (a `body` background, a utility class), gate it on a
custom property with a `var()` fallback rather than a bare descendant
selector — `--badge-radius` and the `.display-xl`/`.display-lg`/`.eyebrow`
properties are the established examples; a descendant selector matches
through *any* ancestor with the attribute and breaks nesting, a custom
property cascades by DOM proximity and doesn't. Full mechanics: guide §4a.

## The rules agents violate most (memorize these)

### Typography — Ledger (legacy baseline, verbatim)

- **DM Sans** for ALL UI prose. Inter, SF Pro, Segoe UI, -apple-system are
  **deprecated — never reintroduce**.
- **SF Mono** (`font-mono`) ONLY for technical identifiers: code, paths,
  branch names, PR numbers, issue IDs, session/run IDs, model IDs, hashes,
  env vars. Never on titles, badge labels, or button text.
- **Space Grotesk** (`font-display`) ONLY for the sidebar "Overdeck"
  wordmark. Nowhere else (God View is the lone scoped exception).
- **`font-medium` (500) for everything.** No semibold, no bold. Hierarchy
  comes from size and color contrast, not weight.

### Typography — Broadsheet (tiered weights replace the flat cap)

- **Geist Variable** (`font-body`/`font-display`) for ALL UI prose and the
  sidebar wordmark. **Geist Mono Variable** (`font-mono`) for technical
  identifiers *and* the eyebrow pattern below — the one deliberate widening
  of the mono rule. All four families (Geist, Geist Mono, DM Sans, Space
  Grotesk) are self-hosted `woff2` — never a Google Fonts `<link>`, never a
  hardcoded font-family string in component code.
- **Plain labels are prose, not mono.** Section headings, table headers,
  captions, button and chip text, and keyboard hints that are not the
  `.eyebrow` pattern inherit the body face: no font class. `font-mono-ui`
  is for data values only, such as IDs, paths, models, sizes,
  percentages, costs and times. ESLint rejects hardcoded font families
  (`font-['…']`, a literal `fontFamily`) in `components/resources/` and
  `components/Stage/cockpit/` (PAN-5929).
- **Weight tiers, not a flat cap:** body/UI 400–500, headings 500–600,
  **display tiers only 600–800** (`.display-xl` weight 750, `.display-lg`
  weight 680). Nothing outside `.display-xl`/`.display-lg` may exceed 600 —
  "no bold outside its tier" replaces Ledger's "no bold anywhere."
- **Display scale** (`.display-xl`, `.display-lg`) — page/section heroes and
  hero-editable titles only. One `.display-xl` per page.

### Signal colors — each token means exactly one thing

| Token | Always means | Never |
|---|---|---|
| `--destructive` (red) | Action required — broken, stuck, failed, urgent | decoration, label backgrounds |
| `--warning` (amber) | A **human** must act — In Review phase, awaiting approval, paused | machine activity, costs |
| `--activity`/`--info` (blue) | A **machine** is working — running agents, In Progress | static state, actions (`--primary`) |
| `--signal-review` (purple) | Specialist *activity* — review/ship/planning verbs, live convoys | the In Review *phase* (amber) |
| `--success` (emerald, leaf green in Blueprint) | *Outcome* — merged, done, gates passing | running agents (blue!), idle, queued |
| `--signal-cost` (cyan) | Money only, tabular numerals | token counts or any non-currency metric |
| `--muted-foreground` | The rest state — labels, idle, Backlog/Todo | hiding live signals |

Mnemonic: **amber = human, blue = machine, emerald = outcome, red = broken,
purple = specialist verb, cyan = money, neutral = everything else.**

A running state is blue, because green is for an outcome;
`npm run lint:running-color` checks it.

**State tokens (PAN-4197).** Agent-state UI (Agents page badges, Live view rows, glyphs, left
rails) uses `--state-*`; every other signal use stays on `--info`/`--warning`/`--destructive`/`--success`.
Each has a `-foreground` text variant (≥ 4.5:1 on every surface, enforced by
`state-tokens-contrast.test.ts`). Classes: `badge-bg-state-<s>`, `badge-border-state-<s>`,
`text-state-<s>`, `bg-state-<s>`.

| Token | Always means | Never |
|---|---|---|
| `--state-live` (blue) | A machine is working now | an outcome (`--state-done`) |
| `--state-needs-you` (amber) | The operator must act — blocked input, operator pause, ready to merge | machine waits |
| `--state-stuck` (red) | Stuck or broken — stale, API error, CI failed | idle agents |
| `--state-waiting` (warm neutral) | Waiting on the pipeline or idle | anything a human must answer |
| `--state-done` (emerald, leaf green in Blueprint) | Finished | running agents |

### Color restraint (data-dense views: kanban, trees, lists)

- **Maximum ONE colored signal per card/row.** When everything is colored,
  nothing is. Labels (bug/feature/frontend) are taxonomy → always neutral.
- Three-tier hierarchy: left border (priority/status) · column/group header ·
  at most one special-state badge. All else `text-muted-foreground`.
- Action links monochromatic; the only colored actions are the single primary
  CTA (`text-primary`) and the single destructive action.
- Exception: live, immediately-actionable agent-state badges (⚠ Stuck,
  ⏸ Paused + Unpause) may carry semantic color.

### Badges & indicators

- Tint formula: **8% background / 32% border**
  (`badge-bg-{signal} badge-border-{signal} text-{signal}-foreground`,
  declared in `index.css`) — identical in both themes (D-11, unchanged). No
  pills (`rounded-full`) for status badges. Use these named classes, not
  `bg-{signal}/8 border-{signal}/32`: Tailwind 3 drops a `/N` modifier on a
  `var()`-based color, so those opacity utilities emit no CSS at all
  (PAN-6328).
- A signal token is a fill and a border; its `-foreground` is the text, on every surface
  and on its 8% tint. `text-success` and its like draw that text color, and `text-primary` draws
  `--primary-ink`; in a CSS module or an inline style write `var(--success-foreground)` or
  `var(--primary-ink)` yourself (PAN-8430). Never put a `-foreground` on the
  solid `bg-{signal}` fill: purple-on-purple measures 1.5–1.8:1, and white on
  `--signal-review` is only 3.96:1. A signal-colored button uses the tint:
  `border badge-bg-{signal} badge-border-{signal} hover:border-{signal}
  text-{signal}-foreground` (PAN-6328).
- Radius: the `badge-bg-*` rule also rounds tinted panels, notes, rows and
  buttons, so a theme with pill badges sets `--badge-radius` to `var(--radius)`
  and never to `999px`. `rounded-sm` under Ledger, `rounded-md` under Broadsheet — the one
  deliberate radius-*tier* change from PAN-3410, layered on top of PAN-3706's
  smaller Broadsheet base `--radius` (10px Ledger / 6px Broadsheet), which
  now also shrinks every other `rounded-*` utility computed from it (buttons,
  cards, dialogs — see "Color, surface, and elevation" above). Nothing else
  about the badge *formula* (8%/32% tint) differs between themes.
- Pick ONE indicator pattern per context — don't mix dots + badges + colored
  text for the same concept in one view.

### Broadsheet-only patterns (never under Ledger)

- **Eyebrow** — uppercase `font-mono`, `text-[11px]`, `tracking-[0.12em]`,
  `text-muted-foreground`. Category/kicker labels and quiet text-buttons.
- **Chip** — `rounded-lg h-9 border border-border`, leading 16px icon.
  Dashed variant (`border-dashed`) = additive/tentative action. Selected =
  `border-foreground/40 bg-muted`, never a color.
- **Soft card** — `rounded-xl bg-muted/50 p-5`, optional hairline border, no
  hard border by default. Suggestion/idea/preview content.
- **Keycap hint** — `rounded-md bg-foreground/8 px-1.5 font-mono text-xs`
  glyph (↵, ⌘L) inside or beside a large CTA button (`h-12 rounded-xl`).
  One CTA per view — same single-primary rule as ordinary buttons.
- **Dot-metadata line** — 6px status dot + `font-mono` quiet text, items
  joined by ` · `. Ambient state summaries only.

None of these exist under Ledger — don't backport them, and don't gate them
behind a theme conditional (see "The theme rule for new surfaces" above).

### Lists and switches — named classes, never opacity utilities (both themes)

For list groups, list rows and switches, use the named classes below
(guide §8, "Grouped List and Switch Tracks"). They exist because `--muted`
and `--foreground` are `var()`-based color tokens, and a Tailwind opacity
modifier on a `var()`-based color token (`bg-muted/40`, `bg-foreground/8`)
compiles to no CSS — do not rebuild them from Tailwind opacity utilities.

| Class | Use it for |
|---|---|
| `.list-group-bar` | A collapsible list group's header bar. |
| `.list-row` | A single-line row inside a grouped list (hover tint). |
| `.list-meta` | A metadata strip under an open group. |
| `.match-mark` | A matched-text highlight inside a search or picker row (Go to file). |
| `.switch-track-on` | A checked `role="switch"` track. |
| `.switch-track-locked` | A checked, non-interactive `role="switch"` track. |

Both themes — these are plain CSS classes, not Tailwind utilities, so they
render identically under Ledger and Broadsheet. Adopt them one page at a time, on pages you are already touching; there is no bulk Tailwind config
change that fixes opacity modifiers on `var()`-based tokens globally.

### Fields and focus (every theme, PAN-8430)

- The edge of a field is `--field-border` (3:1 in every theme). `index.css` gives it to every `input`,
  `select` and `textarea`: inside them `border-border` and `border-input` draw it. Never leave a field
  without an edge.
- `index.css` also draws the focus ring of fields, menu rows and options. Write none there.
- A field with an icon, buttons or chips beside it in one box: the box gets `field-frame` and
  `border border-field-border`, the field no border. The box then shows the ring.
- Everything else that takes the focus: `focus-visible:outline focus-visible:outline-2
  focus-visible:outline-offset-2 focus-visible:outline-ring`, with `-outline-offset-2` where a parent
  clips. `ring-ring` or `text-muted-foreground` with an opacity (`/70`) draws nothing. `outline-none` is only for a heading
  or panel with `tabIndex={-1}`.
- Muted is the faintest text there is: no opacity on it.

### Conversation tree (both themes, guide §8)

The conversation list (PAN-7110): **one status mark per row** in a 14 px box, the title on
line 1, a flowing meta line (an item that does not fit drops whole; a label alone on the line
shortens its text with "…") with the model at its right end, and an optional one-sentence note. Successors share one left edge on a 2 px spine; lanes,
side branches and archived rows hang on a 1 px bar one step in. **Latest** is weight 600 under
Broadsheet through `--thread-strong-weight` (Ledger keeps 500 via the `var()` fallback); titles
are 450 via `--thread-title-weight`. Hover actions float over the title's end. On the phone every
row and toggle is at least 44 px. Something new shows as `UnreadMark`, a 6 px square dot with
required hidden text, plus the strong weight on the title. Build new tree rows from `ConversationRowContent` and
`conversation-thread.module.css`, never a second row style.

### Page-not-modal doctrine (theme-independent)

Major creation/composition flows (new project, new workspace, future
editors) are **routed pages**, not modals. Modals are reserved for
confirmations and forms of **4 fields or fewer**. This applies under either
theme — it is not a Broadsheet-only rule. If a diff adds a modal for a
flow with more than 4 fields or a genuine "create X" action, that's a
finding.

### Forbidden patterns (hard bans)

```
bg-gray-800 / text-white / border-gray-700   → bg-card / text-foreground / border-border
bg-blue-600 / text-blue-400                  → bg-primary / text-primary
color: var(--success) (a fill as text)       → var(--success-foreground)
hardcoded hex (#22c55e, #ef4444, …)          → semantic tokens
slate-* grays (cold)                         → neutral-* (warm) — everywhere
bg-signal-review text-signal-review-foreground  → badge-bg-signal-review badge-border-signal-review border text-signal-review-foreground
```

Surfaces: depth via tonal layering (`--card`, `--card-2`), not shadows —
shadows stay reserved for floating elements only (dialogs, dropdowns,
tooltips, popovers, dragged items), never inline cards/panels. Border/wash
values are theme-scoped and no longer share one description: Ledger keeps
low-alpha `color-mix()` borders (`white/6%` dark, `black/8%` light,
near-invisible by design, light-mode cards borderless with an ambient
shadow instead) and the noise-film texture; Broadsheet uses opaque HSL
borders and an ambient corner wash instead (see "Color, surface, and
elevation" above).

### Brand mark — the control ring (guide §19)

The Overdeck logo is the **control ring**: orbit ring + center hub + one agent
satellite on the ring (reads as the O of Overdeck). In-app, render it ONLY via
the `OverdeckMark` component (`src/dashboard/frontend/src/components/OverdeckMark.tsx`)
with `text-primary` — never inline a copy of the geometry, never use the lucide
Eye, the old stacked diamonds, or tan/copper colors. Canonical SVGs:
`/favicon.svg`, `logo/overdeck-{light,dark}.svg`, desktop icons in
`apps/desktop/resources/`. Two-tone indigo (#4f46e5 + #818cf8 light bg,
#6366f1 + #a5b4fc dark bg); minimum size 16px, mark-only below wordmark scale.

## Workflow

- Before styling anything new, open the system map mockup (or, for
  Broadsheet-specific patterns, `style-guide-v2.html`) and find the nearest
  existing primitive — match it, don't invent.
- For mockups: build with the real tokens — copy the `@font-face`
  declarations and the light/dark color blocks from `index.css`, self-hosted
  (never a Google Fonts `<link>`) — and state conformance deltas explicitly.
  Put mockups in `docs/design/`.
- Reviewing UI diffs: grep the diff for forbidden patterns above and for
  `font-bold|font-semibold` outside `.display-xl`/`.display-lg`, `Inter`,
  `rounded-full.*badge`, `slate-`, and any hardcoded `font-family:` string in
  component code (it should always be `font-body`/`font-display`/`font-mono`)
  — each hit is a finding.
- Reviewing list/switch markup: grep the diff for `bg-muted/` or
  `bg-foreground/` on list groups, list rows, metadata strips, or switch
  tracks — each hit is a finding; it should be `.list-group-bar`/`.list-row`/
  `.list-meta`/`.switch-track-on`/`.switch-track-locked` instead.
- Reviewing frontend diffs: the React Compiler memoizes components, so a new
  `useMemo(`, `useCallback(` or `memo(` is a finding. So is any new or raised
  row in `scripts/react-compiler-skip-baseline.txt` or
  `scripts/manual-memo-baseline.txt`, and any new path in
  `eslint-react-compiler-allowlist.json`. See `docs/DASHBOARD-ARCHITECTURE.md`
  "React Compiler".
