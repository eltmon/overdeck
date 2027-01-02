---
name: pan-plan
description: "pan plan <id> — start issue planning, including non-interactive --auto mode; also finalize/done planning artifacts"
triggers:
  - pan plan
  - plan issue
  - auto plan
  - plan finalize
  - plan done
  - finalize planning
  - complete planning
  - next part
allowed-tools:
  - Bash
  - Read
  - Glob
  - Grep
---

# Overdeck Planning Lifecycle

`pan plan <id>` is the plan-ONLY verb: it starts a planning session for an issue and produces a PRD and xBRIEF, but it does not start the work agent. Use `pan start <id>` when you want planning and work in one command.

Use `--auto` when the user wants the planning agent to run non-interactively and infer defensible defaults. Use `--probe` when the plan needs an adversarial pre-finalize self-pass; effort `high` or above (the default) enables the same probe instructions automatically.

## Available commands

```bash
pan plan <id> [--auto] [--auto-start] [--probe] [--model <model>] [--harness claude-code|pi|codex] [--effort low|medium|high|xhigh|max] [--local|--remote]
pan plan finalize [-w <path>] [--issue <id>] [--json] [--no-promote] [--no-quality-lint] [--no-prd]
pan plan done <id> [--no-prd]
pan plan next-part [id] [--json]
```

## Starting planning

```bash
pan plan PAN-1071
```

This calls the dashboard planning endpoint, creates the planning workspace, and starts the planning agent. The dashboard can also start the same flow from the issue's **Plan and start…** action.

## Auto-planning

```bash
pan plan PAN-1071 --auto
```

Auto-planning runs the same planning agent without interactive questions:

- The agent must not ask the user questions.
- Ambiguous but non-contradictory choices are resolved with defensible defaults.
- Inferred choices are recorded in `plan.autoDecisions[]` with a summary and rationale.
- The agent escalates only when authoritative inputs genuinely contradict each other.

The dashboard issue card's **Auto-plan** action sends the same `auto: true` request.

## Probe pass

```bash
pan plan PAN-1071 --probe
```

`--probe` adds an adversarial self-review section to the planning prompt before finalize. The planner attacks hidden assumptions, ambiguous "done" criteria, unhandled failure modes, and missing dependency edges, then records acted-on findings in `continue.json` decisions with a `PROBE:` prefix. Effort `high` or above (the default) includes this section automatically.

## Auto-start after planning

```bash
pan start PAN-1071
```

`pan start <id>` is the paved-road way to plan (non-interactively by default) and start the work agent in one command. The work agent auto-starts after planning finalizes.

The legacy `--auto-start` flag on `pan plan <id>` is deprecated and kept only through the deprecation window. It stamped `autoSpawnOnFinalize: true` into the planning agent state so `pan plan finalize` could start the work agent after it promoted the plan; use `pan start <id>` instead.

## Finalizing (`pan plan finalize`)

Run this from inside the planning workspace after the planning agent has produced a complete `.overdeck/spec.vbrief.json`.

```bash
pan plan finalize
```

What it does:

1. Reads `.overdeck/spec.vbrief.json` from the current workspace (walks up if needed).
2. Validates the tasks already stored in `plan.items[]`, including their declared dependencies.
3. Flips the spec's `plan.status` from `draft` to `proposed`.
4. Calls the dashboard's complete-planning endpoint to promote the canonical spec into `.pan/specs/` in the project repo (or the configured plan-home repo for polyrepo projects), commit and push the feature branch, transition the tracker state to Planned, and terminate the planning session — same flow as `pan plan done` and the dashboard Done button.
5. Returns a summary of finalized xBRIEF tasks and promotion status, or JSON with `--json`.

Use `-w <path>` to point at another workspace. When that workspace folder is not named `feature-<issue>`, pass `--issue <id>` (or finalize falls back to the plan's `plan.id`), and note that promotion still reads only the issue-named folder, so finalize such a workspace with `--no-promote`. Use `--no-promote` to leave the spec at `status=proposed` without promoting (rare; for humans who want to review the plan in the dashboard before clicking Done). Finalize runs xBRIEF quality lint by default; use `--no-quality-lint` only as a loud one-run emergency bypass when the plan must be promoted despite known quality issues. Use `--critic` to require a plan critique (see "Plan critic" below) on an issue that has no critic label.

### PRD-first gate

Finalize and complete-planning refuse to promote a plan unless a **PRD draft** of at least 20 lines exists for the issue. `roles/plan.md` has always required the PRD as the first artifact; this gate makes it mechanical. The gate searches, in order, for `<ISSUE-ID>.md` (uppercase then lowercase) under `<projectRoot>/.pan/drafts/` then `<workspace>/.pan/drafts/`; the first existing file with ≥20 lines satisfies it. A found-but-thinner draft fails with its line count; a fully missing draft fails naming the canonical path to write. `pan start <id> --auto` is structurally exempt (it synthesizes a minimal xBRIEF and never POSTs complete-planning, so the gate cannot block it). Use `--no-prd` (on `finalize` or `done`) only for a genuinely trivial issue that went through interactive planning anyway — it prints a yellow `⚠ PRD gate SKIPPED` warning and tells the endpoint to skip the check too.

### Plan critic

A flagged plan gets one independent critique before finalize promotes it (PAN-4341). A plan is flagged when its issue carries the label `architecture`, `substrate-improvement` or `security`, or when finalize runs with `--critic`. There is no bypass flag; the operator's bypass is removing the label. If the labels cannot be read, finalize warns and treats the plan as not flagged.

- **Config.** Set `roles.plan.sub.critic.model` in `~/.overdeck/config.yaml` to a model from a different family than the planner (for example a GPT model under a Claude planner). There is no default. When it is unset or in the planner's family, finalize refuses.
- **Dispatch.** On a missing or stale critique, finalize starts one read-only worker named `plan-critic-r<N>` on that model, waits up to 540 s for both of its reports (first the behavior it expects from the request alone, then the critique of the draft), and writes `.pan/drafts/<ISSUE>-critique.md` (round 2: `<ISSUE>-critique-2.md`) next to the PRD. Line 1 is `plan-digest: <sha256>` of the draft without lifecycle and finalize-stamp fields. If the critic fails to start, or is still `starting` after 540 s, finalize stops it and refuses; re-run finalize to start a new one.
- **Findings.** Each finding is a heading `## blocks-the-design: <title>`, `## sharpens-framing: <title>` or `## footnote: <title>`. Only `blocks-the-design` findings block.
- **Answering.** Answer each `blocks-the-design` finding with a `### <title>` heading under `## Critique response` in the PRD, then re-run finalize. Change the draft only when the finding requires it; a changed draft makes the critique stale and starts the next round. Never edit the critique file.
- **Expected behavior.** Finalize adds the behaviors that the critic found to `plan.metadata.expectedBehaviors` of the draft. It stops once for the new ones that nothing covers. Answer each one with `"decision": {"type":"covered","item":"<item>","criterion":"<item>.acN"}` or `{"type":"excluded","reason":"<why>"}`; add `"added": true` when you wrote the criterion for it. Do not add scope that the request does not need. An `inferred` behavior may stay open; an `explicit` one may not.
- **Cap.** After two rounds finalize proceeds, and complete-planning lists unanswered titles under `### Unresolved after two critic rounds` in the PRD.
- **Exit code.** Any critique-gate refusal exits 5. With `--json` it prints `{ "success": false, "error": "Plan critique gate failed", "message", "critiqueGate" }`. The Done button and `pan plan done` verify the same gate and return 422 when a required critique is missing, or when the plan does not record a behavior that the critic found; they never start a critic.

When the issue is flagged, run `pan plan finalize` with a 600 s Bash timeout or `run_in_background: true`; a finalize killed mid-wait leaves the critic running, and the next run waits on it.

## Completing planning (`pan plan done`)

`pan plan done <id>` exists for cases where finalize was run with `--no-promote`, or where a planning agent crashed between writing the spec and promoting. It calls the same complete-planning endpoint that `finalize` chains to.

```bash
pan plan done PAN-1071
```

This promotes the workspace xBRIEF to `.pan/specs/` in the project repo, syncs xBRIEF tasks, and transitions the tracker state to Planned. It is subject to the same PRD-first gate as `finalize`; pass `--no-prd` only for a genuinely trivial issue.

## The next part of a ticket (`pan plan next-part`)

```bash
pan plan next-part PAN-1071
```

Use it when the pull request of a ticket is merged, said "Part of #<n>", and the ticket still asks for more. The Flywheel, an operator, a conversation or the work agent of the ticket runs it; the merge itself starts nothing. It merges `origin/main` into the branch, ends the work session, starts a planner that knows the merged parts, and a new work agent builds the plan. What is left and how to build it goes into `.overdeck/next-part.md` of the workspace first; the planner reads it.

A refusal stops and changes nothing, and its text names the next step: open items (`items-open`), a part that is not merged (`part-not-merged`), a pull request that finished the ticket (`ticket-finished`), a conflict with main (`main-conflict`), a pause that somebody set (`paused`). All codes are in `cli/pipeline-commands.mdx`. Give new items new IDs: `pan plan finalize` refuses the ID of a merged item (`merged-item-reused`).

## Related commands

- `pan start <id>` — the paved road: plan (if needed) and start implementation in one command.
- `pan tell <id> <message>` — send feedback to a running planning or work agent.
- `pan kill <id>` — stop a planning or work agent without deleting the workspace.

## See also

- `roles/plan.md` — planning role prompt.
- `docs/XBRIEF.md` — xBRIEF schema, artifact locations, lifecycle states.
