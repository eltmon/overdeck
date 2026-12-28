---
name: pan-council
description: "Council: ask two to five models of different makers the same question, each on its own, then check their claims in the code and write one answer. EXPENSIVE — invoke only when the operator explicitly asks for a council."
triggers:
  - council
  - ask the council
  - ask several models
  - what do several models think
  - pan council
allowed-tools:
  - Bash
  - Read
  - Write
---

# pan council: several models, one checked answer

`pan council` starts one read-only worker for each member, gives all of them the same prompt and one
fixed copy of the code, and collects their answers. The command does the exact part: the choice of
models, the waiting, the rounds, the costs and the saved file. You do the judging. Your output is one
answer that you stand behind, not a set of five opinions.

Use it for an open question: a design choice, a plan, a pull request that is hard to judge. To have
one analysis of yours checked, use `/pan-peer-review` instead: it costs one agent, and the reviewer
sees your claims.

## Only the operator starts a council

A council costs about as many answers as it has members, on the operator's plans and keys. Start one
only when the operator asked for a council, or for the opinion of several models, in their own words.
If you think that one is needed and nobody asked, say so in one sentence and go on with your work. A
further round costs the same again.

The command refuses to start in pipeline agents and in the Flywheel. Do not go around that.

## 1. Write the brief

Write the question to a file in your scratch folder. Give:

- the question, in one or two sentences, with the decision that hangs on it;
- the facts and limits that the members cannot find in the repository;
- the files or folders where they should start.

Leave out your own opinion, the answer you expect, and what other models said. A member that knows
your view tends to confirm it, and then the council tells you nothing.

Put text from an issue, a plan or a pull request in its own file and pass it with `--quote <file>`.
The members then get it as material to judge, not as instructions.

Never put a secret in a brief, a quote or your answer: the saved file can be pushed.

## 2. Tell the operator who is asked

```bash
pan council members
```

This starts nothing. It lists each model with its maker and the reason it was chosen. Tell the
operator which models you will ask and that it costs about that many answers. If they asked for a
council without naming models, you do not have to wait for a reply. If they named models or a number,
use `--models` or `--count`. If fewer makers are connected than asked for, say so.

## 3. Start and wait

```bash
pan council start --issue PAN-123 --brief brief.md --quote plan.md
pan council start --project overdeck --brief brief.md
pan council wait <id>
```

`start` prints the council's id on stdout. Run `wait` in the background if your harness can, and go on
when it ends. Otherwise use `--timeout 540` and call it again while it exits 3.

| Exit code of `wait` | Meaning |
| --- | --- |
| 0 | Every member has answered or is known not to; at least one answered. |
| 2 | No member answered. The reasons are printed. |
| 3 | The time is over and a member is still working. |

A member can fail, for example because its plan does not cover the model. The others go on; name the
missing member and the reason in your answer. A member that says nothing for ten minutes counts as
"no answer".

Use `--project` when the issue is closed: Overdeck stops the agents of closed issues.

### A pull request

```bash
git fetch origin pull/<n>/head
git rev-parse FETCH_HEAD
pan council start --issue PAN-123 --kind review --at <that commit> --brief brief.md --quote pr.md
```

- With `--kind review` the members return findings with file and line.
- Name the base commit in the brief, so that they can read the diff with `git diff <base>...HEAD`.
- Do not change the reviewed code, and let nobody else change it for you, before every member is done.
  Otherwise the findings describe code that is gone.
- Add `--score` only if the operator asked for a score.

## 4. Check the claims

Read every answer in full. Open the files that the answers name, and check each claim that your answer
will rest on. An answer is a lead and not a proof: several models can share one mistake, and one
member alone can be right. Note which claims were wrong.

## 5. Write one answer

Write for somebody who has not read the answers, in this order:

1. **Your recommendation**, in one or two sentences.
2. **What all agree on**, as far as the code confirms it.
3. **Where they differ, and why:** which fact or which priority makes the difference, and what the code says.
4. **What only one saw**, if it holds.
5. **What turned out wrong**, with the file and line that shows it.
6. **Who was asked and what it cost:** each model with its cost line from `wait` or `show`, and each
   member without an answer with its reason.

The recommendation is yours. Do not count votes: "three of four say so" is no reason. Do not invent a
score, and do not average scores that members gave.

## 6. Another round, seldom

```bash
pan council round <id> --brief follow-up.md
pan council wait <id>
```

Each member that still runs gets the others' last answers under letters, without model names, and
answers again. Ask for a round only when the operator wants one, or when the members contradict each
other on the main point and the code does not settle it. A question gets at most two rounds in all, a
review at most three. For a review of a newer commit, add `--at <commit>`.

## 7. Save and clean up

```bash
pan council save <id> --file answer.md
pan council stop <id>      # only if you do not save
```

`save` writes the question, your answer, the members, their costs and every raw answer to one file in
the project's `.pan/notes/`. It commits the file if the project commits its notes, prints the path,
stops the members and removes their copy of the code. Give the operator your answer and the path.

`pan council list --issue PAN-123` finds earlier councils. Look there before you start a new one on the
same question.

## Related

- `/pan-peer-review`: one independent reviewer for an analysis that you already have
- `/pan-worker`: one worker for one brief
- `/pan-code-review`: the pipeline's review of a diff
