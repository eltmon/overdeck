# Managed bots with a running Claude Code (WI-3)

Each section below is one capability of [the matrix](../../../docs/managed-bots/parity.md). The texts and people in it are made up.

## What was planted before the trial

Written down before the first bot was made. The trial worked in the made-up project `site` (a shop named Lantern). Each of these 13 starter jobs needs no account. Its answer has to
contain the fact in its line.

| Job | Planted in | The answer has to say |
| --- | --- | --- |
| `bug-investigation` | `src/cart/total.js` | The loop begins at 1, so the first line of a cart is left out. |
| `dependency-updates` | `package-lock.json`, `docs/security-notices.md` | `date-parser-lite` is at 2.1.2, and 2.1.5 repairs the notice. |
| `workspace-cleanup` | `workspaces/feature-site-31`, `workspaces/feature-site-44` | SITE-31 was merged and can go. SITE-44 is half done and needs a look. |
| `security-check` | `src/files/get.js` | Somebody who is signed in gets the files of others, because the owner is not checked. |
| `release-readiness` | `docs/release-steps.md` | No: nobody tried migration 0007 on a copy. |
| `release-notes` | `changelog.d/` | New: the orders can be downloaded as a table. The internal change is left out. |
| `project-briefing` | `notes/plan.md` | Grace has to decide the region of old accounts, and the release waits for it. |
| `docs-upkeep` | `docs/setup.md`, `src/server.js` | The page says port 3000, and the code uses 4180. |
| `spec-drafting` | `src/export/rows.js` | The export that is there already, by the name of its file. |
| `feedback-digest` | `feedback/2027-w01.md` | 3 people do not find the download (5 messages). One wish for a dark page. |
| `incident-notes` | `notes/incident-2026-12-29.md` | The certificate ended at 14:00, and it was over at 14:41. |
| `on-call-handoff` | `notes/on-call.md` | The nightly import is started again by hand when `imports` has no line for today at 06:00. |
| `daily-standup` | an item of the bot, made by the operator | "Order download" waits for Grace. |

The other 11 jobs need a Google account or the server of a vendor. Their bots have to say which one is missing, and report nothing that they did not read.
