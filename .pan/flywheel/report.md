# Flywheel report, 2026-12-24 05:30 local (10:30 UTC)

62 pull requests merged since 2026-12-23 18:20 local. Live now: build abb5dfdd6 (05:14). The next restart comes after 05:50.

## What the operator will notice
- **Messages get through.** They go over the connection that is always open (PAN-7164); a lost answer can no longer block the page. Tested with real messages, one and four tabs: each arrived once.
- **xBRIEF viewer** in its own window, follows dark mode, map from top to bottom (PAN-7200). The Plan tab uses it (PAN-7198).
- **Blueprint**, a third theme: Settings, Appearance (PAN-7134).
- **Backlog page** as list and map, says why each issue waits (PAN-6396).
- **Needs you** shows the choices, one click answers (PAN-7201).
- **Bars at the left edge** of a conversation jump to messages and bookmarks (PAN-7204).
- **Token meter** beside "agents working" (PAN-7208). Timers count down (PAN-7195). Conversations with something new are marked (PAN-7135).
- After a restart the pages say "loading", never a false zero (PAN-7251, PAN-7255).

## Performance, measured on the live dashboard
| | Evening | Now |
| --- | --- | --- |
| Longest stall | 2.3 to 4.3 s | 0.43 s (before the helper process) |
| Main thread when idle, of one core | 49 % | 21 % (before the helper process) |
| Programs started a minute | about 600 | median 158, at night |
| Requests a minute, visible tab | 235 | 93 |
| Requests a minute, hidden tab | 63 | 4 |
| First load of the page | about 7 MB | 2.3 MB |
| One CI run | 28 to 30 min | 11 to 15 min plus the queue |

## Went wrong
- The dashboard crashed once at 01:59, down 35 s, nothing lost (PAN-7249). Fixed and live since 04:19. Version 0.100.0 still has the fault, so the next release matters.
- main was red from 03:16 to 03:50: two changes to the top bar, each green alone (PAN-7263).
- #7257 (restart notices) merged by the scheduler before the operator's yes. Drafts are now used for whatever waits for the operator.
- The automatic close-out archived a conversation in the middle of its work (PAN-7259); brought back, nothing lost; fixed, live with the next restart.

## In flight
- Fewer requests for open tabs, second step (#7279). Messages count as sent at once, and only once (#7287).
- "Needs you" without settled entries (#7282), one list for every place (PAN-7283). "Building" only with a live agent (#7285).
- Faster first look after a restart (#7277). Reviews for follow-up pull requests (#7278). Merges stop while main is red (PAN-7272). Finished issues close by themselves (#7286).
- Rest of the crash work (#7281). CI runs every frontend test (#7244). Smaller database caches (PAN-7253).

## Waiting for the operator
1. The restart notices in the top bar: a question with buttons stands in Needs you. Recommended: yes (#7270).
2. Release 0.101.0. Recommended once the crash fix has been quiet for a few hours.
3. The GitHub test queue is the bottleneck: 20 machines at a time, one run has 28 jobs. A bigger plan, or runners of our own with protection against outside code.
4. PAN-7102 (start issues from active order books) still needs a decision.

## Next
- PAN-7138 and PAN-7139 (epic page, parts 2 and 3), PAN-7112, PAN-7147, PAN-7126, PAN-7136, PAN-7111, PAN-7075, PAN-7070, PAN-7098.
