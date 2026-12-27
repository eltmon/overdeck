# PAN-7480: the check for each row of "Where everything goes"

The rows are those of the table in `.pan/drafts/PAN-7480.md`. "Spec" is
`src/dashboard/frontend/tests/pan-7480-left-side.spec.ts`. The unit tests are in
`src/dashboard/frontend/src/components/`, in `frame/__tests__/` when no folder is named.

| Row | Check |
|---|---|
| Project mark, name, path, switcher menu | `ProjectSwitcher.test.tsx`; Spec "the project line names where New starts…" |
| Project home, Files, Work, Flywheel, Order books, Usage | `LeftNav.test.tsx`, `LeftMenu.test.tsx`; Spec "is icons at first…"; `LeftColumn.test.tsx` (Files) |
| More and its groups, Experimental gate | `LeftMenu.test.tsx` "More opens a popup…", `LeftNav.test.tsx` |
| New conversation button, `N` | `NewConversationButton.test.tsx`; Spec "the project line…" |
| Second line: model, harness, effort, target project | `NewConversationButton.test.tsx`; Spec "the project line names where New starts…" |
| Arrow menu: pickers, Retrospective, "with options…" | `NewConversationButton.test.tsx` |
| Workspaces group | `WorkspacesSection.test.tsx`; Spec "the issues: open ones first…"; `ticket-workspace.spec.ts`, `epic-page.spec.ts` |
| Active / All N; Started by; "N hidden by Mine · Show all" | `ConversationsSection.test.tsx`; `pan-6825-left-column-origin.spec.ts`; Spec "tab, filter and place…" |
| This project / All projects | `ConversationsSection.test.tsx`, `ProjectSwitcher.test.tsx` |
| All / Favorites, sort menu | `CommandDeck/ConversationList.test.tsx`; Spec pictures "conversations-favorites" |
| Sections, threads, lanes, groups, row menu, drag, bulk bar, keys, linked machines | `CommandDeck/ConversationList*.test.tsx`, `ConversationRow.linked.test.tsx`; `pan-7110-conversation-thread.spec.ts`, `pan-6611-successors.spec.ts` |
| Issues heading, fold arrow, count | `ListTabs.test.tsx`, `LeftColumn.test.tsx`; Spec "both lists at once…" |
| CI, deploy and identity chips; "· 14:05" | `ProjectFactsLine.test.tsx`, `ProjectSwitcher.test.tsx` |
| `+` start or create an issue | `pan-6887-start-issue.spec.ts`, `IssuesSection.test.tsx` |
| Filter All, Alive, Failed; Planned | `IssuesSection.test.tsx`; Spec "the issues: … three filters" |
| Rename project, Copy project name | `ProjectSwitcher.test.tsx` "rename in the project line", "copies the project name"; Spec "the project line…" |
| Membership notices | `CommandDeck/CommandDeck.test.tsx`, `ProjectSwitcher.test.tsx` |
| Issue row and its open contents | `FeatureItem*.test.tsx`; `pan-7452-merged-words.spec.ts`, `pan-4201-issue-tree.spec.ts` |
| Plan usage: chips, rings, refresh, popup, `OPEN_PLAN_USAGE_EVENT` | `LeftMenu.test.tsx`, `plan-usage/__tests__/PlanUsageWidget.test.tsx` |
| Settings, Machines, Bots | `LeftColumnFooter.test.tsx`; Spec "is icons at first…" |
| Usage notices, "Configure usage tracking", "New: Bots" | `plan-usage/__tests__/PlanUsageNotices.test.tsx`, `PlanUsageEmptyState.test.tsx`, `LeftColumnFooter.test.tsx`; Spec "More, Help and the hints…" |
| Version, update, Rebuild, data age, `?` | `LeftColumnFooter.test.tsx`; Spec "More, Help and the hints…" |
| Width drag, `[`, drawer, "Open navigation" | `LeftColumn.test.tsx`; Spec "widths" and "below 900 px…" |
| Lines to resize the menu and Workspaces | Gone: `pan-6600-left-column-dividers.spec.ts` covers the one line that stays |

No control was found without a row.

## Speed

`baseline.json` and `after.json` hold medians of three sessions with 300 rows: load 607 ms and
583 ms, scroll 446 ms and 460 ms of task time.
