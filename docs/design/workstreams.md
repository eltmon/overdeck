# One effort across several tickets (PAN-7109)

**Recommendation: no new concept. Build an epic page, and let loose conversations and pull requests attach to it.** The clickable mockup is [mockups/workstreams/index.html](mockups/workstreams/index.html): A is the epic page, B is a named group.

## What exists today

| Need | Epic | Order book | Ticket workspace (PAN-6979, branch `feature/pan-6979`) | Missing |
| --- | --- | --- | --- | --- |
| Tickets of one effort, several repositories | A count for issues labelled `epic` (`epic-progress.ts:26`). Jira and Rally rows carry their parent (`jira-issue-poller.ts:34`), open tickets only. | Yes, but skips issues in another open book (`from-epic.ts:219`) | One ticket | One list of all children, closed ones too |
| A ticket's pull requests | No | Those of Overdeck's own work | Adopting is refused if the ticket's home project has none (`member-adopt.ts:168`) | Showing pull requests found by key (`routes/tickets.ts:43`) without adopting them |
| Conversation without a ticket | The link accepts an epic's key (`conversation-issue-link.ts:30`) | No | Its own ticket's only | The page that gathers them |
| Pull request without a ticket | No | No, items are issues (`orders.ts:50`) | No | A place to store it |
| "Waits for that pull request" | No | Issues and release tags only (`orders.ts:53`) | No | A place to store it |
| Replaced or optional ticket | No | No | No | A mark set by you |
| Merged but not finished; what to open next | No | Counts closed issues (`resolver.ts:423`) | Within one ticket | Both, across tickets |

Order books plan what Overdeck starts. They do not follow what a person did, so they stay as they are.

## What each tracker can tell us

| Tracker | Children of an epic | Replaced by, blocked by |
| --- | --- | --- |
| Jira | **Works today**, across Jira projects, up to 100 (`tracker/jira.ts:567`) | New read: links are not requested (`tracker/jira.ts:53`) |
| Rally | **Works today** for a feature's stories and defects (`tracker/rally.ts:555`) | Not read |
| Linear | New read. Our client returns nothing (`tracker/linear.ts:467`), but the Linear SDK has `children` and `project`. | New read: the SDK has `relations` |
| GitHub | New read. Our client returns nothing (`tracker/github.ts:391`), but GitHub's `sub_issues` route answers. | New read: `dependencies/blocked_by` answers |
| GitLab | Our client is not built (`tracker/gitlab.ts:84`) | Not read |

## Answers

**Is a new concept needed?** No. A and B show the same page. B adds a name, a create step and a "finished" status that you keep up yourself, and it still needs all of A's reads. It gains one thing: it can hold tickets from several epics.

**Without an epic.** The page opens for any ticket that has children or attached items, so the main ticket can be the anchor. An effort with no ticket at all has no page. If that is common, choose B.

**Joining and leaving.** You attach a conversation or a pull request link, and confirm. A conversation linked to one of the tickets comes along by itself. Detach removes only the link. A conversation on a linked machine is linked there and is read-only here.

**"Waits for".** You add it on an open pull request and choose *merged* or *deployed*. *Merged* is read from GitHub for any repository your account can read. The existing sweep refreshes an open pull request every 60 seconds and stops once it merges (`pull-request-sync-service.ts:84`, `:383`). One outside your projects costs one GitHub call each time. *Deployed* is known only where release checks are set up (`factory-release-checks.ts:188`). Elsewhere you press "It's deployed". A wait is a note: it does not lock the merge.

**Replaced and optional.** You mark them in Overdeck. The ticket stays visible but stops counting as needed work.

**Finished.** A ticket is finished when its pull requests are merged *and* its tracker status is a done status. Merged with an earlier status, such as QA, shows under "Merged, not finished". The epic moves to Finished when someone closes it in the tracker. Overdeck never changes a ticket's or an epic's status on a tracker with its own workflow, so the page only links there.

**Name.** "Epic". Overdeck uses the word already, and an epic becomes a row in Workspaces with its tickets under it. Project, workspace, lane and order book mean other things. For B, "Workstream" is free.

## What is stored

One small table in `overdeck.db`, keyed by the anchor ticket: attached pull requests, waits (with who confirmed a deploy) and the two marks. You enter each row, so none of it can be derived. The existing stores do not fit: `conversation_pull_requests` needs a conversation (`infra.ts:184`), and `pr-watches.json` holds an agent's wake-ups, 50 at most (`pull-request-watches.ts:31`). It stays out of `.pan/`, because an effort spans repositories and some are public. The cost: it stays on one machine, as conversation links do.

## Rough size

After PAN-6979 merges, three issues, about 40 to 45 files with tests and docs:

1. **Read**: children for Linear and GitHub, and one route that joins tickets, pull requests found by key, and conversations (about 14 files).
2. **Store**: the table, attach, detach, waits, marks, and their refresh (about 13 files).
3. **Show**: the page, the rows in Workspaces, phone width and docs (about 16 files).

B adds roughly 10 to 15 files: groups, create, rename, finish and a second section in the left column.
