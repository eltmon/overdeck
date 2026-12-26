# Project Home redesign (approved 2026-12-19)

Open `mockup.html` in a browser. The bar at the top switches direction, theme, project type and backlog state.

## What the operator approved

- **The top is direction A (Masthead).** One header band holds the name, metadata, facts and tools.
- **New conversation expands.** Pressing it opens direction B's message box inside A's header (`a-composer-typing-light.png`; try it in `mockup.html`). Direction B is otherwise not built.
- **The backlog panel under Pipeline**, as shown. The operator expects to ask for tweaks later.

## Corrections to the mockup

- "Landed this week" shows 469, which includes bookkeeping commits. The build leaves those out.

`a-*`, `b-*` and `backlog-*` are screenshots of the mockup.

## Built

PAN-6397 built the Pipeline card and the backlog panel as one table, with the shared list in `src/dashboard/frontend/src/components/backlog/list/` (`rowStatus.ts`, `backlogRows.ts`, `useProjectBacklog.ts`, `IssueRow.tsx`, `IssueTableHead.tsx`, `BacklogPanel.tsx`, `BacklogPickupMenuItems.tsx`). The merge train is the one line `MergeTrainLine` under the lanes. Recorded deviations from the mockup:

- **Release, Park and Unpark** are items at the top of the backlog row's right-click menu, not entries in the shared issue-action registry, because only a backlog row knows its pickup facts (PRD D-5).
- **The lanes are the real lanes.** The mockup drew Building, In review and Stalled; the build keeps Ready to merge and Parent tickets too, shows only lanes that hold an issue, and keeps the lane text `<title> · <count>` (PRD D-7).
- **No extra menu rows.** "Open in a tab", "Open on GitHub" and "Copy issue id" are not added; the shared issue menu is the menu and a click opens the drawer. Arrow-key row navigation is not built (PRD D-9).
- **Virtualization** goes through `lib/useVirtualList.ts` (PAN-6446), the dashboard's one virtualized-list hook.
