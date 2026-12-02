# Shape brief — Resources page mockup (PAN-5857)

Produced with `/impeccable shape` (impeccable v4.7.0). Every section item reads this before it writes code.

**How this brief was made.** `impeccable context --target docs/design/resources-page/index.html` reported `NO_PRODUCT_MD` and asked for an `init` interview that writes `PRODUCT.md`. The PRD forbids `PRODUCT.md` and `DESIGN.md` at the repo root (`.pan/drafts/PAN-5857.md`, D-10). It also already answers the shape interview: who uses the page, the job, the content ranges, the states and the boundaries. So this brief takes its answers from the PRD and the live captures instead of asking the operator, and it marks the remaining assumptions. The visual authority is `design/style-guide/STYLE-GUIDE.md` plus the `pan-style-guide` skill (D-10). Where impeccable's craft floor conflicts with the PRD or the style guide, the PRD and the style guide win. Two conflicts are known: the PRD asks for an eyebrow kicker above each section title (WI-2 step 5), and for a colored left rail on attention rows (WI-3).

## 1. Job and audience

- **Who:** the operator of one Overdeck host. That is one person, technical, running 10 to 40 agents at once on a 64 GB workstation, and often away from the screen while agents work.
- **When they arrive:** something feels wrong (the machine is slow, the disk-alert card fired, Docker filled the disk, a bill arrived), or they make a routine check before they start more agents.
- **Mode:** Operate. Scanability, consistency and trust in the numbers outrank expression.

## 2. Outcome and proof

- **Primary job:** see what uses this machine, what costs money and what needs attention, then free it, all from one page and in the order the operator would act.
- **Success:** the operator can answer "what is wrong right now and what do I click" in under 5 seconds, and "who is holding my RAM and disk" in under 30 seconds, with no row shown twice.
- **Real evidence:** the 2026-12-02 capture had 111 agent rows, 57 of them bare Herdr panes, while `/` was 98% full and the page showed disk 0 and Docker 0. The mockup must make that exact situation readable.
- **Product-specific truth:** resources belong to issues. An issue holds agents, terminal panes, a Docker stack, a workspace on disk and possibly a paid Fly Machine. Releasing an issue frees all of it at once.

## 3. Selected direction

- **Visual authority:** the incumbent Broadsheet theme. This is an extension of the existing system, not a new visual world. Geist and Geist Mono, a warm neutral ramp, stepped surfaces, opaque hairline borders, 13 px / 1.6 body type, and signal colors that each mean one thing (red = broken, amber = a human must act, blue = a machine is working, emerald = done, cyan = money).
- **Structural thesis:** an action-ordered page, read top to bottom. (1) Needs attention, (2) What you're paying for, (3) Capacity, (4) Held by issue, (5) Disk, (6) System, (7) Other linked machines. Each section answers one question. A section with nothing to say shrinks to one line, or is absent if it is the paid band.
- **Focal moment:** the Needs attention list. When the host is healthy it is one quiet emerald line; when it is not, each entry is one sentence and one button.
- **Implementation consequence:** dense tables and grouped lists instead of cards. Numbers use tabular numerals. Long groups collapse with "Show all N". Every destructive control opens a confirmation step that lists the exact targets and what is freed.

## 4. Scope and boundaries

- **Fidelity:** a clickable, static mockup at production visual quality. It is plain HTML, CSS and JS from `file://`, with no network and nothing wired.
- **Breadth:** the one page, three fixtures (`many-panes`, `disk-full`, `empty`), light and dark, desktop (1600 px) and phone (390 px).
- **Untouched:** everything under `src/`. The mockup never invents a new visual vocabulary when a Broadsheet primitive exists.
- **Anti-goals:** no deep-wipe entry point; no machine switcher as the default; no hero-metric cards; no sparkline decoration; no green for running agents; no pill badges; no shadow on inline surfaces.

## 5. States and ranges

| Content | Minimum | Typical | Maximum seen |
|---|---|---|---|
| Agent rows | 0 (`empty`) | 20–40 | 111 (57 bare panes) |
| Issues holding resources | 0 | 8–15 | 29 |
| Disk breakdown entries | 3 | 30 | 55 |
| Paid machines | absent | 0–2 | 3 |
| Linked machines | absent | 1 | 2 |

Material states: nothing wrong; disk amber (≥ 85%) or red (≥ 95%); memory below the 10 GiB reserve; spawn gate closed; a collector that cannot read ("unavailable", never 0); a merge in progress (refusal state); protected disk entries (no button, even when largest); long groups collapsed; bulk selection active.

## 6. Interaction and layout

- One column, max 1280 px wide. Sections are separated by space and a hairline, not boxed in cards.
- Section head: eyebrow kicker (Geist Mono, 11 px, uppercase), then a 15 px, weight 600 title, then an optional one-line summary in muted text. The page title "Resources" is the only `.display-xl`.
- Rows are single-line tables. At most one colored signal per row. Actions are quiet text buttons, right-aligned, and the destructive one names its action ("Stop", "Release everything").
- Confirmation step: a modal (the only use of a modal on this page) with the title, the exact target list (scrolls when long), the impact lines, then Cancel and the named action. A refusal state replaces the action button with the reason.
- Bulk selection: checkboxes on rows; a fixed bar at the bottom of the viewport appears with the count and the bulk actions.
- History chart: the legend doubles as series toggles; hover shows a vertical rule and a readout; annotation markers jump to and flash the row they name.
- At 390 px tables become stacked rows (name line, then a metadata line), with no horizontal scroll.

## 7. Constraints and open decisions

- **Binding:** `file://` only (fonts embedded as base64), no framework, no build step, inline SVG charts, zero console errors, keyboard focus visible on every control, Escape closes the modal, motion respects `prefers-reduced-motion`.
- **Decided by the PRD, not by section builders:** section order (FR-2), the action catalog and its confirmation contents (§6), the thresholds (D-8), the linked-machines recommendation (D-11), the spawn estimate (1.5 GiB per agent above a 10 GiB reserve, WI-5).
- **Assumptions (not confirmed by the operator):** that the page is used mostly on a desktop monitor, so the phone layout only needs to read and act, not to compare; and that the operator wants issue rows sorted by RAM rather than by disk or by cost.
- **Left to the operator in WI-15:** layout approval, and the linked-machines strip or switcher.
