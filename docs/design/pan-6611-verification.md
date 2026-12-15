# Successor organization verification

Browser verification found two layout defects, both fixed in this item: compact
lane content exceeded a 240px column, and successor padding let the favorite
star cover the overflow button. Lane text now truncates within its own flex
container while the provider and controls remain outside it. Lanes remain
single-line rows. Successors reserve the existing 22px star gutter.

The shared SQL projection was extracted into `conversation-select.ts` in the
single-detach item to stay within the mapper's file-size cap. The cost-recording
hook was rebuilt because it bundles database initialization. No caps were raised.
The first build's package smoke test hit a read-only shared npm cache; the full
build passed using a workspace-local cache. Initial fixture/type errors were
fixed; no checks or requirements were skipped.

## Evidence

These are actual built-dashboard captures, not the synthetic preview. The
baseline was captured before production edits. Both runs used an isolated HOME;
neither touched the operator's dashboard. The final browser journey uses real
SQLite records and real PATCH requests. Read overrides supply live/pending
visual states without launching agents, and an unavailable About summary
proves that retained history appears independently of summary generation.

| Width | Before | After light | After dark |
| --- | --- | --- | --- |
| 240px | [Light baseline](pan-6611-before-240-light.png) | [Light](pan-6611-after-240-light.png) | [Dark](pan-6611-after-240-dark.png) |
| 264px | Baseline retained in session scratch | [Light](pan-6611-after-264-light.png) | [Dark](pan-6611-after-264-dark.png) |
| 320px | [Dark baseline](pan-6611-before-320-dark.png) | [Light](pan-6611-after-320-light.png) | [Dark](pan-6611-after-320-dark.png) |

[Collapsed with selected successor](pan-6611-collapsed-selected.png) and
[history after restart](pan-6611-final-state.png) cover the remaining states.
The surrounding empty-project shell and notices belong to the isolated fixture.

## Visual critique

Inspected all six final width/theme captures and compared the saved baselines.
The 18px/36px connectors distinguish source, successor, and nested successor.
The disclosure has a visible count and native focus ring. Full source identity
remains in the link's accessible name and title when visible text truncates.
Provider text occupies a separate compact line, so it remains visible at 240px.
The neutral Latest caption adds no second status color. Failed and ended rows
retain their existing glyphs; lanes remain compact.

At narrow widths, lane title/report text can truncate to preserve the model and
controls. Full title and lane identity have tooltips; the full report text stays
in the accessible DOM. Source/model text keeps the established 10px minimum.
No new typography, color, border, or spacing tokens were introduced.

Impeccable `detect --json` ran once on ConversationList, ConversationRow,
conversation-successors.module.css, and ConversationAboutDrawer and returned
`[]`. The browser review found no remaining blocking layout or interaction
issue in the changed surface.

## Checks

- Focused backend tests pass: detach invariants, old-database top-ups, immutable
  history, name replacement, source removal, lane restrictions, lifecycle
  close-out, pending/recovered forks, atomic bulk refusal, and indexed counts.
- Focused frontend tests pass: grouping, preference selection, disclosure,
  virtualization, both menus, pending states, and history without a summary.
- The Playwright journey passes real single/bulk moves, same-HOME restart,
  title/session/transcript identity, retained descendants and lane rows, failed
  writes without regrouping, focus restoration, and 400/401/403/404/409 responses.
- Every width/theme combination checks conversation-list overflow and clicks
  both successor and lane overflow controls. Enter/Space disclosure and the
  selected-child collapsed policy are exercised in the browser.
- Full build, full typecheck, and changed-file lint pass. The frontend was rebuilt
  and its relevant component tests rerun after the browser-driven layout fixes.
