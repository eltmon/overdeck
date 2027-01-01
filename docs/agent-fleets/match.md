# Delegation by capability

Developer notes for PAN-8208. The user's page is
[Agents page: Give work to whoever has the capabilities](../../reference/agents-directory.mdx#give-work-to-whoever-has-the-capabilities).

A request says what the work needs. One target must have all of it, or nothing starts. The decision is kept as it was made.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| The rule that chooses | `src/lib/fleet/match-resolve.ts`, `resolveMatch` | nobody; a pure function |
| The two matches of a request, and its decision in the log | `src/lib/fleet/match-guard.ts`, `guardMatch` | the door, through `ledgerLog.place` |
| `match_exceptions` in `overdeck.db`: refused jobs that the operator can allow, or allowed | the same module | `guardMatch`, `allowException` |
| The decision: `selection.match`, `selection.candidates`, `selection.earlier` | the delegation log ([log](./log.md)) | `ledgerLog.place`; a retry moves the old one to `earlier` |
| Tags | [the catalog](./tags.md) | the operator or an import |
| Who the caller sees, and who takes work from them | nobody; it is derived on read | `src/dashboard/server/services/agent-directory-targets.ts` |
| Preferences (`MatchPolicy`) | the fleet policy ([policy](./policy.md)) | `matchPolicyOf`, from the snapshot of the request |

The shapes are in `packages/contracts/src/delegation-log.ts`.

## How it chooses

1. `requiredTags` gives each tag one spelling and refuses `write` and `write:<vendor>`. `startMatchedWorker` has taken one `write:<vendor>` out before that: such a request goes to the [owner of the vendor](./owner.md) and to nobody else.
2. Only targets that the caller may see come in. A tag that only a hidden target has is answered like one that nobody has.
3. Of the targets with all tags that take work, and that the policy does not forbid, the lowest rank in the policy wins, then the earlier tag of `tie_break`, then the agent that the step of a [playbook](./playbooks.md) prefers, then the lowest id. Only code can hand that preference in. The order of the list never counts.
4. A named target is checked for access first and for tags second, so an exception for a tag never looks like a way around a grant.

A request with a target and no tags gets the rule `by-description` and an empty tag list. It never counts as a match. Raise `MATCH_RULE_VERSION` with every change of these rules.

`refusesAtWorkerDoor` says what this door cannot hand over: a managed bot takes work in its chats, an external agent takes no model or harness, and a worker here takes no `freshContext`.

## The doors

`startMatchedWorker` (`src/dashboard/server/routes/workers.ts`) serves `POST /api/workers` (the CLI), `POST /api/fleet/workers` (`start_worker`) and `POST /api/self/workers`
(`delegate_task`). `parseStartWorkerBody` refuses `capabilities`, `target` and `taskType`, so a door that does not match, such as the one for a linked machine, cannot start the work as if nothing was required.

The workers of a managed bot come through it too (`work-launch.ts`, PAN-8191). They start later and without a credential, so `onBehalf` names the session of the bot for the log and the job for the
digest. The target is always the worker here. See [Managed bot work](../managed-bots/work.md).

The second match is `confirm`. `startWorker` awaits it after the budget and before `ledger.admit`; `sendClient` before `ledgerLog.admit`. It reads the targets again with the
credential of the request. When it throws `MatchRefusedError`, the door answers 409 and nothing was launched or sent.

`GET /api/agent-directory/match` (`match_capability`) asks `resolveMatch` and nothing else. No door takes its answer.

## Requester and approver

The **requester** supplies the task and the tags. An agent's token works on its own issue and is the parent, whatever the body says. No field of a body asks for an exception,
so an override flag, a name or a sentence in the task gives nothing. The **approver** is the operator in their own sign-in: `directory.editor`, as for the tags. No token has that, and
the CLI's internal token does not either. Task ownership, a schedule, a relay and the parent of a worker give no approval.

| Route | Scope | Who |
| --- | --- | --- |
| `GET /api/agent-directory/match` | `read:state` | everybody who has it; each gets their own targets |
| `POST /api/agent-directory/log/:id/allow` | `admin` | the operator in person |

An exception:

- exists only for `capability-mismatch` of a named target. A missing grant, an unreachable target and a write at a vendor are other refusals.
- belongs to a SHA-256 of who asks, the issue, parent, task, tags, target and every option. A change of any of them is another job.
- covers the tags that were missing then, and no others.
- is good for one start within `EXCEPTION_MS` (an hour). `confirm` uses it up in one SQL statement. A start that fails before that leaves it.

## Who reads a decision

`seenBy` says whose view of the agents a decision was made from. `forReader` (`src/lib/fleet/log-query.ts`) gives the names and the reasons only to a reader with access to everything and to `seenBy`. The case behind it:
the CLI asks for a conversation with the operator's view, and that conversation may read its own row. It then gets the tags, the code and who got the work.

A decision keeps at most `CANDIDATES_MAX` (50) candidates, the chosen one first, and counts the rest. It holds ids, names, tags and reasons, never the task. Telemetry has only the
names of the match route and of the tool.

## The screen

`match-explain.tsx` in `src/dashboard/frontend/src/components/Agents/directory/` has all words. `ExplainMatch` is the line in a conversation (`ConversationPanel.tsx`, the newest delegation, until an hour after its end) and at a worker in
History (`AgentsDirectory.tsx`). It reads the record and works nothing out. Without access it is not there. `AllowOne` is the operator's exception. `describeReviewRouteRef` (`src/lib/cloister/review-route-records.ts`) puts the review route behind a reviewer's worker into words.

## Test evidence

| Item | Test | It proves |
| --- | --- | --- |
| resolve | `src/lib/fleet/__tests__/match-resolve.test.ts` | all tags or nothing, spelling, the order never counts, ranks, hidden targets, each refusal |
| guard | `src/lib/fleet/__tests__/match-guard.test.ts` | a mismatch through the CLI and MCP, an exception for one job, no right from a flag, a grant that is lost before the start |
| explain | the same file, `explain` | the decision stays after a change of policy, a refusal stays after a retry, no names for another reader |
| explain | `src/dashboard/frontend/src/components/Agents/directory/__tests__/match-explain.test.tsx` | the words for each way to choose, the link, no access, offline, the exception |
| screen | `src/dashboard/frontend/tests/pan-8208-match-explain.spec.ts` | the built dashboard at desktop and phone width: a real refusal and exception, keyboard, focus, no line without a delegation |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. No external agent of another organization was asked: in the tests the
send and the launch are fixtures. The clickable mockup is `docs/design/pan-8208-match-explain-mockup.html`.
