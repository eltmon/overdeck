# PAN-6979 UI evidence (W6)

Spec: `src/dashboard/frontend/tests/ticket-workspace.spec.ts`, run against an
isolated dashboard (`startIsolatedDashboard`, its own temp `OVERDECK_HOME`) on
this branch's build, each test in a fresh browser context with no shared
storage state. Fixture: ticket ABC-123 with home `api` (PR #412 open, checks
failing), member `web` on `ABC-123-payment-sheet` (PR #1288 open, approved,
mergeable) and member `deploy` on `ABC-123-applepay-secrets` (PR #77 merged);
two more ticket rows in the registry (ABC-130 agent working, ABC-118 checks
running); three conversations (a linked one in the home workspace, one in the
`web` member worktree, one from linked machine `studio`).

Screenshots were written to `PAN6979_SCREENSHOT_DIR` and inspected by eye;
the PNGs are not committed. Run on 2026-12-21, 4 tests passed.

| File | Theme | Width | What I checked |
| --- | --- | --- | --- |
| `page-1440-light.png` | light | 1440 | Two columns (Conversations and Ticket at 340 px on the right, asserted by box positions). Merge panel: "1 of 3 PRs merged", one emerald segment of three, the failing-checks row with **View checks**, the ready row with the one primary **Merge on GitHub**. Table: api "Checks failing / Needs review / Blocked by checks / Not mergeable", web "Checks passing / Approved / Ready to merge / Mergeable" and its row action, deploy "Merged". Gathered foot line on web and deploy. Remote conversation row tinted with "On studio · read only here". Cost in the money color. |
| `page-1440-dark.png` | dark | 1440 | Same content and layout as light; meter segments, dots and the amber "Ready to merge" text readable on the dark card; no element clipped. |
| `list-1440-light.png` | light | 1440 | Workspaces section above Conversations with no project selected: three ticket rows (key, title, "3 repos · 1 of 3 merged" / "2 repos · 0 of 2 merged" / "1 repo"), one signal each (red Checks failing, blue Agent working, grey Checks running), the open ticket highlighted, "All workspaces · 3 active". |
| `list-1440-dark.png` | dark | 1440 | Same rows and signals in dark; long title truncated with an ellipsis, signal text never truncated. |
| `page-390-light.png` | light | 390 | Single column: header, merge panel, Repositories chips wrapped under the heading, repository rows as labelled cards; the shot shows the first card, because the page scrolls inside its own container. The test asserts the three rows stack vertically (each below the previous, same x). `document.scrollingElement` and the page scroller have scrollWidth equal to clientWidth (no horizontal scroll). |
| `page-390-dark.png` | dark | 390 | Same as light; the primary **Merge on GitHub** button and the View checks button fit beside their text. |
| `list-390-light.png` | light | 390 | The Workspaces section in the left-column drawer (opened through the Open navigation event), same three rows and signals, "All workspaces · 3 active". |
| `list-390-dark.png` | dark | 390 | Same drawer in dark. |

## Further checks (same spec, after review)

| File | Theme | Width | What I checked |
| --- | --- | --- | --- |
| `gather-1440-light.png` | light | 1440 | Gather panel with results: the PR already in the workspace (api #412) checked and disabled with "already in this workspace", ledger #55 unchecked with "Matched on PR body", the ledger branch without a PR, the footer sentence, Attach disabled until a pick. |
| `single-repo-1440-light.png` | light | 1440 | A ticket with no membership record (members `[]`) shows its home row `api home · feature/abc-118 → main` instead of an empty table; the row becomes current in the left column (`aria-current` moved from ABC-123). The "reconnecting" banner and "No PR" come from the spec closing the live-updates socket, which also carries the derived PR state. |
| `all-workspaces-1440-light.png` | light | 1440 | `/workspaces`: Active · 3 and Finished · 0 tabs, filter, table with Ticket, Title, Projects, PRs merged, Needs (one dot plus text) and Updated. |
| `one-project-1440-light.png` | light | 1440 | `/command-deck/ledger`: caption "Workspaces that include ledger", only ABC-130 listed, "All workspaces · 1 active", the real Conversations section below it. |
| `all-workspaces-390-dark.png` | dark | 390 | `/workspaces` as cards (key, merged count, signal, title); no horizontal scroll (asserted). |

`pan-6600-left-column-dividers.spec.ts` (the lower pane and dividers) also passes on this build.
