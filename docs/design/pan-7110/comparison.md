# PAN-7110: the conversation list beside mockup column B

Screenshots: `src/dashboard/frontend/tests/profiling/pan-7110-compare-shots.spec.ts` on the
finished build at `941597ece4c`, after every review fix, against column B of
`docs/design/mockups/conversation-tree/index.html` at `d8b0dccac13`. Each look and mode is one
grid image with a row per width and archived state, the list on the left and column B on the
right; the phone grid holds every look, mode and archived state at 390 px. Both use the WI-1
fixture, which carries the mockup's content. Every browser was a fresh, isolated Playwright
context.

## State by state

| Look | Mode | Width (px) | State | Result |
| --- | --- | --- | --- | --- |
| broadsheet | light | 240 | archived closed | same; lane lines wrap with the key first and the model at the right edge, as in column B |
| broadsheet | light | 240 | archived open | same; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | light | 320 | archived closed | same; lane lines wrap with the key first and the model at the right edge, as in column B |
| broadsheet | light | 320 | archived open | same; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | light | 420 | archived closed | same; lane lines read role, key, badge, model on one line, as in column B |
| broadsheet | light | 420 | archived open | same; lane lines read role, key, badge, model on one line, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | dark | 240 | archived closed | same; lane lines wrap with the key first and the model at the right edge, as in column B |
| broadsheet | dark | 240 | archived open | same; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | dark | 320 | archived closed | same; lane lines wrap with the key first and the model at the right edge, as in column B |
| broadsheet | dark | 320 | archived open | same; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | dark | 420 | archived closed | same; lane lines read role, key, badge, model on one line, as in column B |
| broadsheet | dark | 420 | archived open | same; lane lines read role, key, badge, model on one line, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | light | 240 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B |
| ledger | light | 240 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | light | 320 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B |
| ledger | light | 320 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | light | 420 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines read role, key, badge, model on one line, as in column B |
| ledger | light | 420 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines read role, key, badge, model on one line, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | dark | 240 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B |
| ledger | dark | 240 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | dark | 320 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B |
| ledger | dark | 320 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines wrap with the key first and the model at the right edge, as in column B; archived rows show the archive icon, title and meta, as in column B |
| ledger | dark | 420 | archived closed | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines read role, key, badge, model on one line, as in column B |
| ledger | dark | 420 | archived open | same, except Latest titles stay at weight 500 (Ledger cap) where column B draws 600; lane lines read role, key, badge, model on one line, as in column B; archived rows show the archive icon, title and meta, as in column B |
| broadsheet | light | 390 (phone) | archived closed | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target) |
| broadsheet | light | 390 (phone) | archived open | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target) |
| broadsheet | dark | 390 (phone) | archived closed | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target) |
| broadsheet | dark | 390 (phone) | archived open | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target) |
| ledger | light | 390 (phone) | archived closed | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target); Latest titles at weight 500 (Ledger cap) |
| ledger | light | 390 (phone) | archived open | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target); Latest titles at weight 500 (Ledger cap) |
| ledger | dark | 390 (phone) | archived closed | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target); Latest titles at weight 500 (Ledger cap) |
| ledger | dark | 390 (phone) | archived open | same, except no ⋮ button on any row (D-17), no Needs you or Settled section (the phone groups by project only), and Continued and the pull request as text (every phone control is a 44 px target); Latest titles at weight 500 (Ledger cap) |

## Differences, with their reasons

These hold in every state above; the table does not repeat them.

1. **Context around the list.** The branch screenshot is the rows element of the All projects
   deck, so it shows the project group header ("Alpha") and the project mark on the Needs you
   row. Column B's frame shows the All / Favorites tabs and the sort control and has no project
   header. Both come from the surrounding page, not from the thread design.
2. **Row order and selection.** The fixture's activity times put the polish run first in the
   project group, and no row is selected; column B sorts the export thread first and selects
   `exp3`. The order follows the list's sort, which this issue does not change.
3. **Unread marks are left out (D-16).** Column B's bold unread titles and dots do not appear.
4. **The status glyph of a working row** is today's tool glyph (for example the terminal mark for
   a running command) where column B draws a spinner. The status resolver is unchanged.
5. **Ledger weight.** Under Ledger, Latest titles and the Latest tag stay at weight 500 through
   the `var()` fallback, because the style guide caps Ledger at 500. Broadsheet draws them at 600,
   as column B does.
6. **The approval note.** The fixture's needs-you row waits on a permission, so it shows
   "Waiting for approval, 6 min"; column B's needs-you row has no wait.
7. **Phone (D-17).** No row menu and no ⋮ button. The phone keeps its project sections, so
   needs-you and settled rows list inside the project, as before this issue. Continued, the pull
   request number and a builder's verdict are text, not links, and the needs-you mark is not a
   button, because every phone control must be a 44 px target; a tap on the row opens it.
8. **Keys and selection (D-14).** Space does not select a row; **Select** in a root's menu does.
   This is behavior and does not show in the screenshots. While a selection exists every row
   moves right by the same 22 px, so a thread keeps one edge (the thread spec checks it).

## Found by review and fixed before these screenshots

- Lane lines read "key, Builder 1"; they now read "Builder 1, key", as in column B and the
  signal table.
- In a wrapped lane line (400 px or narrower) the model sat right after the role or the DONE
  badge; it now ends at the right edge, in line with every row.
- A side branch's model ran about 6 px past the other rows, because D-18 gives a side branch 2 px
  of right padding instead of 8. Its meta line keeps a 6 px right margin, so the title keeps the
  extra room and the meta line ends at the shared edge.
- The offline linked row showed no model; its model now sits at the end when it is known.

`pan-7110-conversation-thread.spec.ts` fails when any row's meta or lane line overflows, does not
end at the shared right edge (8 px in; 12 px on the phone), or has its model short of that edge,
at 240, 320 and 420 px, both modes, with archived rows open, and at 390 px on the phone.
