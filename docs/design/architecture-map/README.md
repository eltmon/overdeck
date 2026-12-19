# Architecture map view: interactive mockup (PAN-6711)

PAN-6725 built this view; the product code is `src/dashboard/frontend/src/components/arch-map/`. The view link is `/architecture-map?project=…`, not the `/deck/…` URL the mockup shows.

This folder holds the design mockup for the dashboard's architecture map view. [PAN-6725](https://github.com/eltmon/overdeck/issues/6725) builds the view from it after the operator approves the layout. The mockup is a design artifact, not product code. It draws data that has the same shape as the PAN-6711 dashboard routes (`ArchMapListResponse`, `ArchMapShowResponse`, `MapImpactResponse` in `packages/contracts/src/arch-map.ts`).

## Open it

Open `index.html` in a browser straight from disk (`file://`). The page has no build step and loads nothing from the network: its CSS and JavaScript are inline, its fonts are the system stack, and its data comes from `fixture.js` next to it.

The dashed bar at the top holds the mockup's own switches, which are not part of the product:

- **Placement:** *Deck tab* shows the map as a tab in the project's Command Deck, beside a conversation tab (like Wiki and Browser). *Full page* shows it as a top-level page with a project picker in the left nav.
- **Show:** *Map* is the view. *Entry points* shows the four ways to reach it. *No maps* shows the empty state for a project without maps.
- **Open files:** *Beside the map* splits the deck when you open a file. *Replace the map tab* opens the file in place of the map.
- **Theme:** light or dark.

The same choices are URL parameters: `placement=deck|page`, `view=map|entry|empty`, `open=beside|replace`, `theme=light|dark` and `box=<boxId>`.

## What it shows

- **Toolbar:** a map picker (the fixture project has two maps), removable input chips for issues, plan files and ranges, an "Add issue" field (type an id and press Enter), a "Changed since" segmented control (Off · 24h · 7d · 30d · 90d) and a legend.
- **Canvas:** groups as labelled regions; each box shows a kind eyebrow, its label and a mono count line such as `3 made · 1 in progress · 1 proposed`. Edges carry labels.
- **Click-through:** click a box to open a side panel that lists its changes by source: Plan items, Pull requests, Workspace (split into committed and uncommitted) and Commits. Each file row has an Open action that shows a mock code tab. A row whose `open` target is `null` (a glob from a plan's `files_scope`, or a file that is not on disk) keeps a disabled Open action with the tooltip "This file is not in this machine's checkout".
- **Unmapped and warnings:** the changed files no box covers, with their count, and the impact warnings as neutral text with an icon.
- **Entry points:** a project Home card "Architecture", an "Architecture map" action in the issue tab's action row, a "Show on architecture map" item in the conversation tab's menu, and `pan map impact PAN-6711 --summary` output that ends in a `view:` link.
- **Empty state:** explains `.pan/maps/<name>.map.json` and `pan map validate`.

## Colours (PAN-6711 D-11)

The style guide's colour law gives each signal colour one meaning: amber means a human must act, blue means a machine is working, emerald means an outcome. The overlay follows it:

| Impact state | Box treatment | Why |
| --- | --- | --- |
| `made` | emerald tint and left rail (`--success`) | merged work is an outcome |
| `in_progress` | blue tint and left rail (`--info`) | work under way in a workspace or open PR |
| `proposed` | dashed neutral outline, no colour | a plan is tentative; nothing has changed yet |
| untouched | neutral border, muted text | the rest state |

Each box carries one coloured signal: its headline state, the highest of its changes in the order made, in progress, proposed. Badges in the side panel use the 8% / 32% tint formula. The tokens are copied from the Broadsheet blocks of `src/dashboard/frontend/src/index.css`.

## Fixture

`fixture.js` sets `window.ARCH_MAP_FIXTURE = { projects, list, map, impact }`.

- `map` is `sample.map.json`, a 13-box map of Overdeck itself in four groups with 15 labelled edges. `pan map validate docs/design/architecture-map/sample.map.json` prints `valid: 13 boxes, 15 edges`. It lives only here; nothing commits it to `.pan/maps/`.
- `list` is an `ArchMapListResponse` with that map and a second, made-up summary (`pipeline`), so the map picker shows.
- `impact` is a `MapImpactResponse`. It is **hand-edited from a real run**, which is the PRD's fallback path, for this reason:
  - The PRD's command, `pan map impact PAN-6711 PAN-6658 --since 30d --map-file docs/design/architecture-map/sample.map.json`, ran in this workspace on 2026-12-19. It printed 2 MB of JSON (4,500 commit changes), and every touched box headlined `made`, so the blue and dashed states would never show.
  - The seed is the real output of `pan map impact PAN-6711 PAN-6658 origin/main~3..origin/main --map-file docs/design/architecture-map/sample.map.json`, from the same day.
  - Hand edits, all for the mockup only:
    - Dropped PAN-6658's merged-PR changes and the range's commits from the Docs, Dashboard server and Contracts boxes, so the canvas shows all three headline states.
    - Trimmed the Arch-map engine box to six changes and the unmapped list to four.
    - Marked `src/dashboard/server/routes/arch-maps.ts` as uncommitted, to show the Workspace "Uncommitted" sub-group.
    - Added PAN-6725 to the inputs. It has no plan, so the result carries the real warning `PAN-6725 has no plan`.
    - Recomputed every box's `counts` and `state` from its kept changes.
    - Added each change's `open` target by the PAN-6711 D-5 rule: `issue:PAN-6711` when the file exists in this workspace, else `project:overdeck`, else `null`.
    - Replaced home-directory paths with `/home/you/Projects/overdeck`.
  - Its changes therefore cover all three states, merged-PR, workspace (committed and uncommitted), plan-item and commit sources, four unmapped changes, one warning, and `open: null` rows (globs and deleted files).

## Screenshots

`node docs/design/architecture-map/tools/shots.mjs` loads `index.html` from `file://` in a fresh, isolated Chromium context at 1440×900. It writes `screenshots/deck-light.png`, `deck-dark.png`, `box-selected-light.png` (the CLI box's side panel), `full-page-light.png` and `entry-points-light.png`. It exits 1 if the page makes any request that is not a `file:` URL, raises a page error, or lacks an element the acceptance criteria name.

## Questions for the operator (PAN-6711 WI-7)

The work agent asks these one at a time and records the answers in `APPROVAL.md`. The recommended option comes first.

1. **Placement.** The map view can open as a tab in the project's Command Deck, beside conversations (like Wiki and Browser), or as its own full page. Which should PAN-6725 build? Options: *Deck tab (recommended):* opens beside the conversation you are in, one tab per map per project; *Full page:* a top-level page with a project picker, reached from the left nav; *Both:* a deck tab plus a full-page route.
2. **Colours.** Made is emerald (an outcome), in progress is blue (work under way), and proposed is a dashed neutral outline (tentative, no colour), following the style guide's colour law. Keep this? Options: *Keep as shown (recommended)*; *Change it (describe in Other)*.
3. **Entry points.** The view is reachable from a project Home card, an issue tab action and a conversation menu item, and `pan map impact` prints a link to it. Keep all four? Options: *All four (recommended)*; *Drop some (name them in Other)*.
4. **Opening files.** Clicking Open on a file opens it in a code tab. Should that tab open beside the map (the deck splits) or replace the map tab? Options: *Beside the map (recommended):* the map stays on screen; *Replace the map tab*.
