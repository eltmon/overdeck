# Critique — Resources page mockup (PAN-5857 WI-12)

Method: dual-agent (A: design review sub-agent · B: detector and browser sub-agent), impeccable v4.7.0 `critique`, then `adapt` (390×844) and `polish`.

Run notes:

- Target: `docs/design/resources-page/index.html`, all three fixtures × both themes at 1600×1000, plus `many-panes` at 390×844.
- Assessment B ran `impeccable detect --json` on the directory, on `index.html`, and on the rendered `file://` URL per state. It also injected the `detect.js` overlay through a read-only static server.
- The snapshot was not persisted to `.impeccable/critique/`: PRD D-10 forbids `.impeccable/` at the repo root, so this file is the archive.
- Questions skipped: PRD WI-12 decides scope ("fix every finding that does not conflict with §6 or pan-style-guide"). Operator review happens once, in WI-15, through AskUserQuestion.

## Design health score (Assessment A, before fixes)

| # | Heuristic | Score | Key issue |
|---|---|---|---|
| 1 | Visibility of system status | 3 | Headline numbers contradicted each other (RAM counted twice, gate "Open" over "0 more agents") |
| 2 | Match system / real world | 3 | "10.7 GB reserve" for a configured 10 GiB; Herdr pane ids used as names |
| 3 | User control and freedom | 3 | Every destructive action confirmed; Cancel focused; Escape returns focus |
| 4 | Consistency and standards | 2 | "Stop" in three styles; the widest-blast action neutral while a one-agent Stop was red |
| 5 | Error prevention | 3 | Exact targets, protected rows, refusals; conversation targets not recognisable |
| 6 | Recognition rather than recall | 2 | Seven identical "Conversation ~/…" rows; dialogs named `w2FA:pF` |
| 7 | Flexibility and efficiency | 2 | No select-all, one sort order, no section jump |
| 8 | Aesthetic and minimalist design | 3 | 28 bordered "Release everything" buttons, 8-row annotation list |
| 9 | Error recognition and recovery | 3 | Raw collector error shown with an action; "unavailable" at 2.4:1 |
| 10 | Help and documentation | 2 | Summaries and one formula tooltip; no help for "reserve", "spawn gate", "protected" |
| **Total** | | **26/40** | Acceptable |

**Design specificity.** Assessment A judged the design specific to Overdeck. It is built from Herdr panes, issue-owned stacks and Fly Machines, the spawn gate, the #5834 merge refusal and protected transcripts. The Capacity strip is the most generic element: a KPI row the PRD fixes.

**Deterministic scan (Assessment B).** Static markup: 10 `low-contrast` warnings. Rendered states:

| State | Findings | low-contrast | tiny-text | skipped-heading | straggler |
|---|---|---|---|---|---|
| many-panes light 1600 | 47 | 27 | 18 | 1 | 1 |
| many-panes dark 1600 | 22 | 2 | 18 | 1 | 1 |
| disk-full light 1600 | 37 | 20 | 16 | 1 | 0 |
| empty dark 1600 | 4 | 1 | 1 | 0 | 2 |
| many-panes light 390 | 50 | 29 | 18 | 1 | 2 |

Fonts were not flagged, because the tracked `.impeccable/config.json` ignores `overused-font` for Geist (PAN-3410 D-1). Mechanically, these passed:

- zero console errors and failed requests;
- only Geist and Geist Mono in use;
- no weight above 600 outside the display classes;
- no 9999 px radius;
- shadows only on floating elements;
- no overflow at 390 px;
- a visible focus ring on every Tab stop.

The two sources agree on contrast and page height. The detector undercounts faint text: it reports one or two hits per state, against about 42 cells.

## Findings and their disposition

| # | Sev. | Finding | Source | Disposition |
|---|---|---|---|---|
| 1 | P1 | RAM counted twice: issue rows included finished sessions also listed under Finished | A | **Fixed.** Issue RAM counts live agents and panes only; the agents cell says "work, review finished · 781 MB under Finished"; Release everything still frees both and says how much comes from finished sessions (`held-by-issue.js`). |
| 2 | P1 | Spawn tile showed "Open" in amber over "can start 0 more agents" | A | **Fixed.** The value leads with the answer ("0 more agents"); the meaning reads "Gate open. This host can start 0 more agents: memory is at the 10 GiB reserve…" (`capacity.js`). |
| 3 | P1 | Docker figures offered as actions while the Docker collector fails | A | **Fixed.** Needs attention no longer picks a Docker prune as the top reclaim while the collector fails (it now offers the bun cache). Docker rows in Disk carry "last read 22:55". The prune buttons stay because §6 requires them. |
| 4 | P1 | Disk tile "free of total" vs Disk "used" disagree by the root reserve | A | **Fixed.** The tile says "(45.4 GB reserved for root)". |
| 5 | P1 | "Largest" named three different things | A | **Fixed.** The tile says "Largest single item"; Needs attention keeps "Largest thing you can free now". These are two distinct, labeled meanings. |
| 6 | P1 | Disk breakdown covered 219 GB of 827 GB used and implied it was complete | A | **Fixed.** A ranked "Everything else on / — not broken down" row (607 GB) and "51 entries … cover 219 GB" in the summary line (`disk.js`). |
| 7 | P1 | many-panes page was 6,065 px, over the NFR-5 budget | A, B | **Fixed.** Now 5,888 px. The history list shows 3 annotations plus "Show all 8" (`history.js`), and Held by issue shows 10 rows plus "Show all" (`held-by-issue.js`). |
| 8 | P1 | Agents and conversations identified by Herdr pane id | A | **Fixed.** Conversation rows and dialogs lead with a conversation name; dialog targets lead with "<issue> <role> agent/session"; the pane id is last, in parentheses. Conversation names are derived from the agent id and marked sample: the payload carries none, and #5840/#5843 must add one. |
| 9 | P2 | "Stop" in three styles; two red buttons in one expanded issue panel; widest-blast action neutral | A | **Fixed.** One rule (`base.css`): a red outline only for irreversible deletion (Destroy, Tear down stack). Stop, Kill, Release, Close and the bulk action are neutral bordered buttons everywhere; their confirmations carry the red. |
| 10 | P2 | Machines strip: emerald dot plus a blue link, two colored signals | A | **Fixed.** The link is neutral (`machines.js`). Paying rows keep cyan money plus the red Destroy, under the style guide's single-destructive-action exception. |
| 11 | P2 | Annotation markers in the no-data gap claimed spikes; markers overlapped; at 390 "21:00UTC" collided | A | **Fixed.** Gap markers draw dashed, and their list entries say "from the process log; no samples then". Overlapping markers step 18 px apart in their own lane above the plot. At 480 px and below, ticks halve and "UTC" moves into the axis title. |
| 12 | P2 | `--faint-foreground` text at 2.4:1 (light) and 3.8:1 (dark), including "unavailable" | A, B | **Fixed.** Data-bearing quiet values ("unavailable", "none", "$0", "not measured", "no reclaim action", the no-data label) use `--muted-foreground`. `.faint` now maps to muted. |
| 13 | P2 | Muted text over the body's corner wash fell to 3.85–3.9:1 | A, B | **Fixed.** The body background is flat `--background`. Muted is 4.83:1 on it, light and dark both pass. This is a conformance delta from the dashboard, recorded in SPEC.md. |
| 14 | P3 | tiny-text: 11.5 px paths (Disk, System, Paying ids), 11 px no-data label | B | **Fixed.** 12 px. The 11 px chart axis labels and the 11 px badges stay: the style guide's eyebrow/mono tier, not flagged by the detector. |
| 15 | P3 | Skipped heading: h2 "Held by issue" followed by h4 | B | **Fixed.** h3 (`held-by-issue.js`). |
| 16 | P3 | Annotation button leaked the row id ("Show vite:orphan:feature-pan-5590") | A | **Fixed.** "Show vite (dev server)". |
| 17 | P3 | Memory "10.7 GB reserve" for a configured 10 GiB | A | **Fixed.** "10 GiB reserve" in Memory, Spawn gate and Needs attention. |
| 18 | P3 | empty: Held showed three zero-count group bars; "about 2,048 days" | A | **Fixed.** One line per slot ("No conversations, finished sessions or leftover terminal panes."); beyond 90 days the forecast reads "Disk is filling slowly: more than 3 months left". |
| 19 | P3 | 390 px: paid rows became 10-line cards; group header wrapped to three lines; touch targets 26–28 px and 14 px checkboxes | A | **Fixed** (adapt). Inline label rows for Paying; the group header action wraps under the title; at 480 px and below buttons are 36 px and checkboxes 20 px. |
| 20 | P3 | Stragglers (a lone last word) | B | **Kept.** Width-dependent advisory; the copy stays as written. |
| 21 | P3 | Held status shown as text while Conversations uses a dot | A | **Kept.** One colored signal per row: issue rows already carry cyan money where a Fly Machine runs, so status stays text there (pan-style-guide color restraint). |
| 22 | P3 | Sample-value dotted underlines next to underlined id links | A | **Kept.** The markers are a mockup control ("Sample markers: Off" removes them); the ids are dotted-underlined only when sample. |
| 23 | P3 | A stopped Sprite still has an enabled Stop that opens a refusal | A | **Kept.** §6 requires `sprite-stop` to open its confirmation step or refusal; the refusal says "Already stopped". |
| 24 | P3 | The switcher variant shows this machine's data under "Viewing mac-rig" | A | **Kept.** D-11: the switcher is the alternative shown only to compare the control; the section comment and SPEC.md say the data stays local. |
| 25 | — | No select-all, a single sort order (RAM), no section jump on a long page | A | **Kept; raised for the operator.** Bulk select is #5845's scope; the sort order is a product decision. Listed in SPEC.md as open questions for WI-15. |
| 26 | — | 16 issues with only finished sessions get a row and a button each | A | **Kept; raised for the operator.** Folding them into one line changes the FR-9 row model; asked in SPEC.md. |
| 27 | P3 | The chart's "Count" title sat inside the no-data band, on the upper panel's 0% gridline | A | **Fixed.** The no-data band is drawn per panel, so the gap and the title stay clear (`history.js`). |
| 28 | P3 | "Workspaces of open issues (27)" next to "28 issues hold …" | A | **Fixed.** The folded row reads "Workspaces of open issues with no reclaim action (27)": PAN-5834's workspace has an action (its refusal) and is ranked separately (`disk.js`). |
| 29 | P2 | Disk rows mix kinds (workspaces, Docker, caches, protected) in pure size order, with no grouping | A | **Kept.** WI-9 specifies a ranked list; folding open-issue workspaces and adding "Everything else on /" (finding 6) cut the noise. |
| 30 | P2 | 17 reclaim buttons in one list; 5 actions in an expanded issue row | A | **Kept.** PRD §6 places one action per entry and fixes the actions on an issue row; the issue row shows only Release everything until expanded. |
| 31 | P3 | The bulk dialog shows a count per verb but no freed total | A | **Kept.** The bulk targets span RAM, panes and whole issues; a single freed total would mix units. Each target's own row shows its figures. Recorded for #5845. |
| 32 | P3 | The Paying "Started" column mixes "38 h ago" and "2 d ago" | A | **Kept.** One shared `fmt.ago` rule (hours below 2 days, then days) keeps every age on the page consistent. |
| 33 | P3 | No in-context help for "reserve", "spawn gate" or "protected" | A | **Partly fixed.** The spawn tile tooltip gives the formula and the 10 GiB reserve; every "Protected" label has a tooltip with its reason. A help page is out of scope for a mockup. |

## Persona red flags (Assessment A) after fixes

- **Alex, power user.** Still missing select-all, a second sort order and a section jump (finding 25).
- **Riley, stress tester.** The RAM sums, the Docker contradiction, "2,048 days" and the unexplained disk space are fixed. The stopped-Sprite refusal and the switcher's local data are kept by decision (findings 23, 24).
- **Casey, mobile.** Touch targets and paid rows are fixed. The page is still about 11,700 px on a phone with no section jump (finding 25).

## Adapt (390×844)

- `scrollWidth` is 390 in every fixture and theme, with a row expanded, with the bulk bar showing, and with a 50-target dialog open.
- Tables become stacked rows with inline labels (Paying, Held by issue, System); grid rows reflow (Disk, agent groups, Linked machines).
- The history chart halves its ticks.
- The bulk bar spans the width with 16 px insets.

## Polish

- Same-role buttons share one style (finding 9).
- The quiet-value color is one token (finding 12).
- Paths use one size (finding 14).
- Headings follow a valid outline (finding 15).
- Toasts move above the bulk bar while it shows.
- No debug output and no dead code: each section owns only its own `<style data-section>`.

## Forbidden-pattern grep

Run from the workspace root. It prints `CLEAN`:

```bash
D=docs/design/resources-page; F="$D/index.html $D/base.css $D/app.js $D/sections/*.js"
{ grep -nE 'font-weight:\s*(700|800|900|bold)' $F | grep -v 'display-'
  grep -nwE 'Inter|slate(-[0-9]+)?' $F $D/tokens.css
  grep -nE 'border-radius:\s*9999' $F $D/tokens.css
  grep -noE '#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?\b' $F | grep -vE ':#[0-9]{3,4}$'
} | grep . || echo CLEAN
```

The last grep drops issue references such as `#5834`. `fonts.css` (base64 data) and `fixtures/` (data, not styling) are not scanned. Hex colors appear only in `tokens.css`. `git status --porcelain` lists no `PRODUCT.md`, `DESIGN.md` or `.impeccable/` path at the repo root.
