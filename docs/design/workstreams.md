# One effort across several tickets (PAN-7109)

**Decided by the operator on 2026-12-23:**

1. **Build A, the epic page.** Loose conversations and pull requests attach to it. B, a named group, is not built.
2. **Attachments and "waits for" notes stay on one machine** at first.
3. **"Waits for" is a note.** It never blocks a merge.
4. **A found pull request counts only after you confirm it**, because throwaway branches turn up.

The clickable mockup is [mockups/workstreams/index.html](mockups/workstreams/index.html). It opens on A.

## What exists today

| Need | Epic | Order book | Ticket workspace (PAN-6979) | Missing |
| --- | --- | --- | --- | --- |
| Tickets of one effort, several repositories | A count for issues labelled `epic` (`epic-progress.ts:26`). Jira and Rally rows carry their parent (`jira-issue-poller.ts:34`), open tickets only. | Yes, but skips issues in another open book (`from-epic.ts:219`) | One ticket | One list of all children, closed ones too |
| A ticket's pull requests | No | Those of Overdeck's own work | Adopting is refused if the ticket's home project has none (`member-adopt.ts:168`), and takes one per project (`:173`, PAN-7118) | Showing pull requests found by key (`routes/tickets.ts:43`) without adopting them |
| Conversation without a ticket | The link accepts an epic's key (`conversation-issue-link.ts:30`) | No | Its own ticket's only | The page that gathers them |
| Pull request without a ticket | No | No, items are issues (`orders.ts:50`) | No | A place to store it |
| "Waits for that pull request" | No | Issues and release tags only (`orders.ts:53`) | No | A place to store it |
| Replaced or optional ticket | No | No | No | A mark set by you |
| Merged but not finished; what to open next | No | Counts closed issues (`resolver.ts:423`) | Within one ticket: merge facts beside the tracker's status | Both, across tickets |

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

**Is a new concept needed?** No. B would show the same page and add a name, a create step and a "finished" status to keep up by hand. Its one gain is holding tickets from several epics.

**Without an epic.** The page opens for any ticket key, so the main ticket can be the anchor. An effort with no ticket at all has no page.

**A ticket's pull requests.** Overdeck's own and those already adopted for the ticket count at once. One found by the key in its branch or title shows on the ticket as "Found, not confirmed". Until you confirm it, it changes no state: it does not count, block, finish a ticket or become "Open next". You confirm one, or all in a list where you untick the wrong ones. Each is asked once, and new finds show as a small count. One that only mentions the key stays under "Maybe related". Several in one repository all show.

**Joining and leaving.** You attach a conversation or a pull request link, and confirm. A conversation linked to one of the tickets comes along by itself. Detach removes only the link. A conversation on a linked machine is linked there and is read-only here.

**"Waits for".** You add it on an open pull request and choose *merged* or *deployed*. *Merged* is read from GitHub for any repository your account can read. The existing sweep refreshes an open pull request every 60 seconds and stops once it merges (`pull-request-sync-service.ts:84`, `:383`). One outside your projects costs one GitHub call each time. *Deployed* is known only where release checks are set up (`factory-release-checks.ts:188`). Elsewhere you press "It's deployed".

**Replaced and optional.** You mark them in Overdeck. The ticket stays visible but stops counting as needed work.

**Finished.** A ticket is finished when its pull requests are merged *and* its tracker status is a done status. Merged with an earlier status, such as QA, shows under "Merged, not finished". The epic moves to Finished when someone closes it in the tracker. The page writes no status to any tracker. On Jira, Linear and Rally, Overdeck also leaves a ticket gathered from existing pull requests alone when they merge (`ticket-status-owner.ts:38`); PAN-7108 covers the other tickets.

**Name.** "Epic". Overdeck uses the word already, and an epic becomes a row in Workspaces with its tickets under it. Project, workspace, lane and order book mean other things.

## What is stored

One small table in `overdeck.db`, keyed by the anchor ticket: attached pull requests, your answer for each found one, waits, marks (optional, replaced) and which epics to keep in Workspaces. You enter each row, so none of it can be derived. The existing stores do not fit: `conversation_pull_requests` needs a conversation (`infra.ts:184`), and `pr-watches.json` holds an agent's wake-ups, 50 at most (`pull-request-watches.ts:31`). It stays out of `.pan/`, because an effort spans repositories and some are public. The cost: it stays on one machine, as conversation links do.

## Build order

Three issues, one after the other, after PAN-7130 (which tickets count as active). PAN-7118 need not come first.

1. **Read**, [PAN-7137](https://github.com/eltmon/overdeck/issues/7137): an epic's children and their pull requests, in one route. Every found one is "not confirmed" until Store exists.
2. **Store**, [PAN-7138](https://github.com/eltmon/overdeck/issues/7138): the table, attach, confirm, waits, marks, and their refresh.
3. **Show**, [PAN-7139](https://github.com/eltmon/overdeck/issues/7139): the page with its conversations, the rows in Workspaces, phone width and user docs.
