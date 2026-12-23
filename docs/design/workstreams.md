# One effort across several tickets (PAN-7109)

**Recommendation: no new concept. Build an epic page, and let loose conversations and pull requests attach to it.** The clickable mockup is [mockups/workstreams/index.html](mockups/workstreams/index.html): A is the epic page, B is a named group. Lines were checked on 2026-12-23. "6979" means branch `feature/pan-6979`, not merged yet.

## What exists today

| Need | Epic | Order book | Ticket workspace (6979) | Missing |
| --- | --- | --- | --- | --- |
| Tickets of one effort, in several repositories | Only a count, and only for issues labelled `epic` (`epic-progress.ts:26`, `pipeline-helpers.ts:446`). Members come from the backlog sequence (`sequence-canonical.ts:77`). | Yes, but an issue in another open book is skipped (`from-epic.ts:219`). Another project's issues only warn (`issue-sources.ts:204`). | One ticket | A list of the epic's tickets, read from the tracker |
| Conversation without a ticket | Half there: the link accepts any valid key, so also an epic's (`conversation-issue-link.ts:30`). The issue view lists it (`useIssueConversations.ts:21`). | No | Only its own ticket's | A page that gathers these with the tickets' conversations |
| Pull request without a ticket | No | No, items are issues (`orders.ts:50`) | No. Adopting one makes it a member that must merge. | A place to store it |
| "Waits for that pull request", also someone else's | No | Issues and release tags only (`orders.ts:53`, `:55`) | No | A place to store it. Any GitHub pull request can already be read (`pull-request-sync-service.ts:489`). |
| Replaced or optional ticket | No | No | No | A mark set by you |
| Merged but not finished | No | Counts closed issues (`resolver.ts:423`) | Finished means merged | Showing both facts side by side |
| What to open next | No | What Overdeck may start next | Within one ticket | One ordered list |

Order books plan what Overdeck starts. They do not follow what a person did, so they stay as they are.

## What each tracker can tell us

| Tracker | Children of an epic | Replaced by, blocked by |
| --- | --- | --- |
| Jira | **Works today**, across Jira projects, up to 100 (`jira.ts:567`). The dashboard's own list holds only open issues of registered projects (`jira-issue-poller.ts:47`), so the page must ask for the children itself. | New read: issue links are not in the requested fields (`jira.ts:53`) |
| Rally | **Works today** for stories and defects of a feature, up to 200 of each (`rally.ts:555`) | Not read |
| Linear | New read. The client returns nothing and says Linear has no hierarchy (`linear.ts:467`), but its SDK has `children`, `parent` and `project`. | New read: `relations` exists in the SDK |
| GitHub | New read. The client returns nothing (`github.ts:391`), but the `sub_issues` route answers, and we already read its counts (`issue-data-service.ts:1161`). | New read: the `dependencies/blocked_by` route answers |
| GitLab | The tracker client is not built (`gitlab.ts:84`) | Not available |

## Answers

**Is a new concept needed?** No. A and B show the same page. B adds a name, a create step and a "finished" status that you must keep up yourself, and it still needs all of A's reads. B gains one thing: it can hold tickets from several epics.

**Without an epic.** The same page opens for any ticket that has children or attached items, so a parent ticket or the main ticket of the effort can be the anchor. An effort with no ticket at all has no page. If that is common, B is the better choice.

**Joining and leaving.** You choose "Attach", pick a conversation or paste a pull request link, and confirm. A conversation is linked to the epic's key with today's link action. A conversation linked to one of the tickets comes along by itself. Detach removes only the link. A conversation on a linked machine is linked on that machine and is read-only here.

**"Waits for".** You add it on an open pull request and choose *merged* or *deployed*. *Merged* is read from GitHub, for your own and other people's pull requests, if your account can read the repository. A GitLab merge request outside your projects needs a new read. *Deployed* is known only for a registered project with release checks set up (`factory-release-checks.ts:188`). Everywhere else the page says so, and you press "It's deployed". A wait is a note: it does not lock the merge.

**Replaced and optional.** Both are marks that you set in Overdeck. Such a ticket stays visible but no longer counts as needed work. Reading "duplicate of" links from trackers can follow later, as a suggestion you confirm.

**Finished.** A ticket is finished when its pull requests are merged *and* its tracker status is a done status. Merged with an earlier status, such as QA, shows under "Merged, not finished". The epic moves to Finished when someone closes it in the tracker. When all needed work is done, the page says so and links there. This page changes neither status.

**Name.** "Epic". It is already Overdeck's word, also for a Rally feature or a Linear or GitHub parent issue. In the left column an epic is a row in Workspaces with its tickets under it, so there is no new section. Project, workspace, lane and order book have other meanings here. If you choose B, "Workstream" is free: the docs use it once, in passing.

## What is stored

One small table in `overdeck.db`, keyed by the anchor ticket: attached pull requests, waits (with who confirmed a deploy, and when) and the two marks. None of it can be derived, because each row is something you said. It is not kept in `.pan/`, because an effort spans several repositories and some are public. The cost is that it stays on one machine, as conversation links do today.

## Rough size

After 6979 merges, three issues, about 35 to 45 files with tests and docs:

1. **Read an epic's children** for Linear and GitHub, plus one route that joins tickets, pull requests and conversations (about 12 files).
2. **The table and its routes**: attach, detach, waits, marks, and refreshing pull requests that are not ours (about 12 files).
3. **The page**, the nested rows in Workspaces, phone width and docs (about 15 files).

B adds roughly 10 to 15 files: groups, create, rename, finish and a second section in the left column.
