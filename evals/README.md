# Overdeck Evals

Run the eval suite with:

```bash
npm run eval
```

Evalite runs every `*.eval.ts` file under `evals/` and stores local run data under `node_modules/.evalite/`. These evals are not part of the blocking CI gate yet because future cases may call models and introduce cost or nondeterminism.

## Prompt-regression protection

The flywheel soul-degradation incident showed that prompt files are load-bearing safety surfaces with zero mechanical protection. This directory now houses regression coverage for `roles/*.md` and `sync-sources/skills/pan-flywheel/SKILL.md`.

### Deterministic rail tests

[`tests/unit/evals/prompt-rails.test.ts`](../tests/unit/evals/prompt-rails.test.ts) asserts that load-bearing rail text still exists in the prompt files. It runs in the default `npm test` path and requires no model calls. Covered rails include:

- Flywheel author/assignee gate, `vetoed` absolutism, saturation cap, and `auto_pickup_backlog` switch.
- The auto-pickable predicate and the canonical review synthesis blocker format.

### Live-model golden-scenario evals

Evals that call a model live under `npm run eval`. They read the model from `OVERDECK_EVAL_MODEL` and fail loudly if it is unset.

| Eval | File | What it proves |
| --- | --- | --- |
| Flywheel launch-vs-report | [`flywheel-launch.eval.ts`](./flywheel-launch.eval.ts) | Given a fixture board, the flywheel role emits launch actions for eligible issues and respects the author/assignee gate, veto, and `blocks-main` emergency override. |
| Review synthesis blocker format | [`review-synthesis.eval.ts`](./review-synthesis.eval.ts) | Given fixture convoy reviewer reports, the review role produces the canonical synthesis blocker format and a changes-requested verdict. |
| Missing behavior | [`missing-behavior.eval.ts`](./missing-behavior.eval.ts) | Given a request and a plan that forgot, covers or excludes one result of it, the plan critic and the planner list the expected behavior from the request first, and leave an open entry for the forgotten result only. |
| Jev smoke | [jev-smoke.eval.ts](./jev-smoke.eval.ts) | Given 8 labeled messages, Jev's question-detection Noul agrees with the label. Skipped unless config.yaml has jev.model and a TypeSafe/Zen key. |
| Jev turn-end | [jev-turn-end.eval.ts](./jev-turn-end.eval.ts) | Given the 40-row `evals/fixtures/jev-turn-end.json` set, Jev's `turn_end_kind` Choice (confidence-gated at `TURN_END_MIN_CONFIDENCE`) agrees with the label; prints `perClassMetrics` as a table after the run. Skipped unless config.yaml has jev.model and a TypeSafe/Zen key. |
| Jev acceptance criteria | [jev-acceptance-criteria.eval.ts](./jev-acceptance-criteria.eval.ts) | Given 60+ labeled ACs from .pan/specs, Jev's observable/compound Nouls agree with the labels at the questions.ts thresholds. Skipped unless config.yaml has jev.model and a TypeSafe/Zen key. |

Jev evals take the model from `jev.model` in config.yaml, never from a literal, and are skipped (with the reason printed) when Jev is not configured.

#### Jev turn-end: measured per-class precision (PAN-4371 WI-12 checkpoint)

Measured with `jev.model = jev-1.13-free`, 2026-09-29 (`cd evals && npx evalite run jev-turn-end.eval.ts`). Overall scorer score: **60% (24/40)**.

| Class | Precision | Recall | Support |
| --- | --- | --- | --- |
| `asks_operator` | 0.7778 | 0.875 | 8 |
| `reports_complete` | 0.8 | 0.8 | 10 |
| `reports_blocked` | 0.6667 | 0.6667 | 9 |
| `progress_update` | 0.75 | 0.3 | 10 |
| `other` | null | 0 | 3 |

The WI-12 gate is `asks_operator` precision ≥ 0.9. **Not met** (measured 0.78 on this 40-row fixture and this free-tier model). Per the checkpoint's fallback, the feature is documented as advisory with accuracy under measurement, and the D-1 thresholds (`TURN_END_MIN_CONFIDENCE = 0.7`, `TURN_END_NEEDS_ANSWER_THRESHOLD = 0.5`) are unchanged — thresholds were not tuned against this fixture set.

`QUESTION_SET_VERSION` is `3` after merging PAN-4372's acceptance-criteria questions into the
same `src/lib/jev/questions.ts` file (both features had independently bumped it 1→2 on their own
branches). The turn-end question text and thresholds are unchanged from when the measurement
above was taken — the bump reflects the merge, not a re-tune.

#### Missing behavior: measured misses and false positives (PAN-7863)

Measured with `claude-opus-5-6`, effort `high`, route `claude-cli`, on 2026-12-28. Each case ran three times as the critic and three times as the planner, in two turns: the list from the request, then the plan. "First wording" asked which other input, order, actor, state or failure makes the request go wrong. "Current wording" accepts an `inferred` entry only for a concrete case where a literal reading contradicts the requested outcome, without a new condition or obligation. Cases, labels and scorer are the same for both.

| Case | Variant | Gaps in the plan | Missed, first wording | Missed, current wording | False positives per run, first wording | False positives per run, current wording |
| --- | --- | --- | --- | --- | --- | --- |
| `gap`: the second, different event is lost | critic | 1 | 0, 0, 0 | 0, 0, 0 | 8, 8, 7 | 0, 0, 0 |
| `gap` | planner | 1 | 0, 0, 0 | 0, 0, 0 | 5, 6, 5 | 0, 0, 0 |
| `covered`: a criterion covers that event | critic | 0 | 0, 0, 0 | 0, 0, 0 | 6, 6, 5 | 0, 0, 0 |
| `covered` | planner | 0 | 0, 0, 0 | 0, 0, 0 | 5, 6, 4 | 0, 0, 0 |
| `excluded`: a NonGoal leaves that event out | critic | 0 | 0, 0, 0 | 0, 0, 0 | 6, 5, 5 | 0, 0, 0 |
| `excluded` | planner | 0 | 0, 0, 0 | 0, 0, 0 | 4, 3, 3 | 0, 0, 0 |

- **Labeled gaps.** Neither wording missed one. The first wording left 97 false positives in 18 answers, the current one none. Every entry of the 18 answers with the current wording was readable, so no zero comes from a dropped entry.
- **What the list no longer holds.** The dropped entries include real engineering risks: two deliveries at the same moment, an event whose run failed to start, events from before the feature was on. The labels do not count them, so "missed 0" does not say that nothing is lost. With the current wording the critic reported the first two as `sharpens-framing` findings on the `covered` plan in 3 of 3 runs, read by hand; the scorer does not count findings. The planner has no second place where they show up.
- **Held-out check.** Three more plans from other domains (amounts stored as text, an appointment that moves, an API with pages of 100) were written for this comparison and are not in the repository. Each forgets one result. The first wording found it in 12 of 12 answers, with 66 false positives; the current one in 6 of 6, with none.
- **Limits.** These are small plans with one item, and each request hints at its own gap. An entry counts as the gap when it contains the words in the fixture's `expectedGaps`, so a loosely related entry can count too. The critic variant ran on a Claude model here; `roles.plan.sub.critic.model` names a model of another family for a Claude planner, and that is not measured.

`handWrittenReports` in the fixtures are written by a person. They test the code paths in `src/lib/planning/__tests__/missing-behavior-intake.test.ts`, and are no result of a model. Run it again:

```bash
cd evals && OVERDECK_EVAL_MODEL=claude-opus-5-6 OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli npx evalite run missing-behavior.eval.ts
```

The records are in `evals/results/missing-behavior.jsonl`. Their `score` is the share of gaps found and does not include false positives; `missed` and `falsePositives` are separate metrics.

### Shared harness

[`evals/lib/prompt-harness.ts`](./lib/prompt-harness.ts) exports helpers used by the live-model evals:

- `loadPromptFile(relPath)` — reads a prompt file resolved from the repo root.
- `runPromptScenario(opts)` — resolves the model named by `OVERDECK_EVAL_MODEL` through the model catalog, dispatches to Anthropic (streamed Messages API) or OpenAI (Responses API), and returns `{ text, run }`. Takes exactly one of `user` (a single turn) or `messages` (a multi-turn `{ role, content }[]` ending with a user turn). Rejects before any network call if both or neither are given, `messages` ends with an assistant turn, the variable is unset, the model is unknown or deprecated, or the provider is unsupported.
- `extractJsonArray(text)` — leniently extracts the first top-level JSON array from a model response, including through ` ```json ` fences.
- [`evals/lib/eval-model.ts`](./lib/eval-model.ts) — `resolveEvalModelConfig(env, opts)`, the pure resolver that turns `OVERDECK_EVAL_MODEL`/`OVERDECK_EVAL_EFFORT`/`OVERDECK_EVAL_OPENAI_VIA`/`OVERDECK_EVAL_ANTHROPIC_VIA` into a complete, provider-neutral request config.
- [`evals/lib/eval-usage.ts`](./lib/eval-usage.ts) — normalizes Anthropic and OpenAI usage objects into a shared `EvalUsage` shape and prices them via `src/lib/cost.ts`.
- [`evals/lib/openai-responses.ts`](./lib/openai-responses.ts) — the OpenAI Responses API call, routed to the direct API or the local CLIProxy sidecar.
- [`evals/lib/claude-cli.ts`](./lib/claude-cli.ts) — the `claude-cli` route: runs an Anthropic call through `claude -p` on the logged-in Claude subscription (see below).
- [`evals/lib/eval-results.ts`](./lib/eval-results.ts) — per-case result records under `evals/results/` and the placement-table renderer used by `evals/report.ts`.
- [`evals/lib/fixtures.ts`](./lib/fixtures.ts) — `loadFixtureDir`, `readRepoText` and the credential scan every fixture passes.

There is no hardcoded model fallback. Set the eval model explicitly:

```bash
OVERDECK_EVAL_MODEL=claude-haiku-4-5-20251001 npm run eval
```

### Running Anthropic evals without an API key (`claude-cli` route)

Set `OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli` to run every Anthropic call through the `claude` CLI on the logged-in Claude subscription instead of the Messages API. The route is selected explicitly only; a missing `ANTHROPIC_API_KEY` never switches to it.

```bash
OVERDECK_EVAL_MODEL=claude-sonnet-5-5 OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli npm run eval
```

- Each call runs `claude -p --model <id> --system-prompt-file <file> --tools "" --output-format stream-json --verbose --safe-mode --strict-mcp-config --setting-sources "" [--effort <level>] --no-session-persistence`, with the last user turn on stdin. The system prompt goes through a file under `$TMPDIR/overdeck-eval-claude-cli/` because a large prompt can exceed Linux's 128 KiB single-argument limit.
- `ANTHROPIC_API_KEY` is removed from the child environment, so the CLI uses the subscription login. `--bare` is never passed: it disables OAuth.
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is set to the resolved output cap.
- Claude Code adds about 500 tokens of context per call (an environment block and an account note), the same for every model. So CLI-route input token counts are not byte-identical to the API route.
- The CLI cannot send `temperature: 0` (this matters only for models with no effort levels, such as Haiku 4.5), and it decides thinking itself.
- Multi-turn cases (E5) replay their history through a fabricated session: the harness writes `~/.claude/projects/<cwd slug>/<id>.jsonl` and runs `--resume <id> --fork-session`. The id is a hash of the model and the history, so there is one file per distinct history; a rerun overwrites it. These files are never deleted.
- When a reply hits the output cap, the CLI continues by itself with a synthetic "Output token limit hit" turn and joins the segments with no separator. The harness returns only the first segment, with `stopReason: max_tokens`, which matches how the API route truncates at the cap.
- The call rejects when the CLI reports a served model other than the configured one, so a silent CLI model fallback cannot score the wrong model.
- `costUsd` uses the same `src/lib/cost.ts` pricing as the API route, and `costBasis` is `api-equivalent`.

### Supported providers and models

The harness supports Anthropic and OpenAI models only. The model id in `OVERDECK_EVAL_MODEL` must have a row in `MODEL_CAPABILITIES` (`src/lib/model-capabilities.ts`, `src/lib/model-capability-additions.ts`); a dated snapshot suffix such as `claude-haiku-4-5-20251001` is accepted when its undated base (`claude-haiku-4-5`) has a row. A deprecated id (`src/lib/model-deprecations.ts`) rejects, naming its replacement. An unknown id rejects before any request is sent.

### Environment variables

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `OVERDECK_EVAL_MODEL` | Yes | none | No hardcoded fallback; the harness rejects if unset or blank. |
| `OVERDECK_EVAL_EFFORT` | No | `high` (`DEFAULT_EFFORT`) | Must be one of `EFFORT_LEVELS` and, when the model enumerates `effortLevels`, one of that model's allowed levels. Must stay unset for a model with no `effortLevels` (e.g. Haiku 4.5) — setting it there rejects. |
| `OVERDECK_EVAL_OPENAI_VIA` | No | `api` | `api` calls `https://api.openai.com` with `OPENAI_API_KEY`; `cliproxy` calls the local CLIProxy sidecar instead. Any other value rejects. |
| `OVERDECK_EVAL_ANTHROPIC_VIA` | No | `api` | `api` calls the Anthropic Messages API (`ANTHROPIC_API_KEY`); `claude-cli` runs each call through `claude -p` on the logged-in Claude subscription. Any other value rejects. Read only for Anthropic models. |
| `OPENAI_API_KEY` | Only for OpenAI models on route `api` | none | Required before any OpenAI request on the default route. |
| `ANTHROPIC_API_KEY` | Only for Anthropic models on route `api` | none | Resolved by the Anthropic SDK's own credential lookup. |

The harness always sends effort explicitly, because Opus 5.5's API default effort is `medium` — one level below Overdeck's `high` launch effort. Without an explicit value, a live run would not be evaluating Opus 5.5 at the effort Overdeck actually launches it at.

### Request shape per model

- An effort-capable Anthropic model (its catalog row has a non-empty `effortLevels`) gets `thinking: { type: 'adaptive' }` and `output_config: { effort }`. A model with no `effortLevels` gets neither field.
- `temperature: 0` is sent only when the model is not getting adaptive thinking **and** its catalog row does not set `supportsSamplingParams: false`. Models that reject sampling parameters (Sonnet 5.5, Opus 5, Opus 5.5, Fable) never receive `temperature`, and neither does any model once adaptive thinking is on (the API rejects non-default temperature alongside thinking).
- `max_tokens` (Anthropic) / `max_output_tokens` (OpenAI) is the catalog row's `maxOutputTokens`, or `EVAL_DEFAULT_MAX_OUTPUT_TOKENS` (16,000) when the row has none, capped by the caller's `opts.maxTokens` when given.
- The Anthropic call always streams (`client.messages.stream(params).finalMessage()`) — the installed SDK requires streaming once `max_tokens` is large enough to make a non-streaming call risk exceeding the 10-minute request timeout.
- The OpenAI call is `POST <base>/v1/responses` with `instructions` (the system prompt), one `input` item per turn (role `user` or `assistant`), `max_output_tokens`, `reasoning: { effort }` when effort is not null, and no `temperature`.

### Run info and cost

Every `runPromptScenario` call returns `{ text, run }`. `run` carries: `model`, `provider`, `effort`, `thinking`, `temperature`, `maxTokens`, `openaiVia`, `anthropicVia`, `usage` (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`), `costUsd`, `costBasis`, `stopReason`, and `durationMs`. Both live evals (`flywheel-launch.eval.ts`, `review-synthesis.eval.ts`) put `run` into their Evalite task output, so every stored result shows the model, provider, effort, tokens, and cost.

`costBasis` is `'api-equivalent'` when the call went through CLIProxy or the `claude` CLI on a subscription (the number shows what the same tokens would have cost on the API) and `'api'` otherwise. `costUsd` is `null` when `src/lib/cost.ts` has no pricing row for the model.

### Expected cost per eval run

Estimates below assume the flywheel system prompt (≈16 KB ≈ 4K tokens per call × 4 calls) and the review system prompt (≈13 KB ≈ 3.3K tokens × 1 call), an 8K output-token ceiling per call at `high` effort, and `DEFAULT_PRICING` rates from `src/lib/cost.ts`:

| Model | flywheel-launch (4 calls) | review-synthesis (1 call) |
| --- | --- | --- |
| `claude-opus-5-5` | ≤ $0.72 | ≤ $0.18 |
| `claude-sonnet-5-5` | ≤ $0.36 | ≤ $0.09 |
| `gpt-6-sol` | ≤ $0.36 | ≤ $0.09 |
| `claude-haiku-4-5` | ≤ $0.18 | ≤ $0.05 |
| `gpt-6-luna` | ≤ $0.02 | < $0.01 |

Measured values from the first live runs are listed below; replace the estimates when a model is measured.

- `gpt-6-luna` (via `cliproxy`, effort `high`, 2026-09-29): `flywheel launch-vs-report decision` — 2 calls, 9,486 input tokens (incl. cache reads), 413 output tokens, $0.000464. `flywheel order-book drain completion` — 2 calls, 8,871 input tokens (incl. cache reads), 1,346 output tokens, $0.000869. `review synthesis canonical blocker format` — 1 call, 3,317 input tokens (incl. cache reads), 1,019 output tokens, $0.000588. All 5 calls total: 21,674 input tokens, 2,778 output tokens, $0.0019, cost basis `api-equivalent` (billed against a CLIProxy ChatGPT subscription, not the API).
- `claude-sonnet-5-5`: pending a measured run. Without an `ANTHROPIC_API_KEY`, run it on the subscription with the `claude-cli` route: `OVERDECK_EVAL_MODEL=claude-sonnet-5-5 OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli npm run eval`.

### Known limits

- In a Bun-installed workspace, Evalite can fail at start with `Could not locate the bindings file` for `better-sqlite3` (Bun skips the native build). Install the prebuilt binding once with `cd node_modules/.bun/better-sqlite3@*/node_modules/better-sqlite3 && npx prebuild-install`, then rerun `npm run eval`.
- `gpt-6-sol` is not served by the local CLIProxy sidecar (`{"error":{"message":"unknown provider for model gpt-6-sol","code":"model_not_found"}}`); evaluate it with `OPENAI_API_KEY` on the default `api` route instead.
- `xhigh`/`max` effort on OpenAI models was verified only through CLIProxy, not against `api.openai.com` directly.

### CI prompt gate

A PR that diffs `roles/*.md` or `sync-sources/skills/pan-flywheel/SKILL.md` must include a `Prompt-Change:` trailer in at least one commit. The gate is enforced by [`scripts/check-prompt-change-trailer.sh`](../scripts/check-prompt-change-trailer.sh), which `npm run lint` runs as `lint:prompt-trailer`, in CI in the `lint-group (core)` job.

It reads the clone's existing history: `lint-group (core)` checks out the whole history, which its ratchet audit needs too, and without `origin/main` the check fails. A shallow clone can run the script with `--fetch`, which fetches only `main` and `HEAD`, with no blobs and no tags. Until PAN-7336 a job of its own did the same check a second time.

## Model-placement suites

Overdeck places models per role, but vendor benchmarks are measured at `max`/`xhigh` effort while Overdeck launches at `high`. These four suites (PAN-4362) measure the behavior each placement decision depends on, at launch effort, for any model `OVERDECK_EVAL_MODEL` names.

| Suite | File | What it proves | Fixtures and provenance | Placement decision it gates | Output cap |
| --- | --- | --- | --- | --- | --- |
| E2 review recall | [`review-recall.eval.ts`](./review-recall.eval.ts) | A review lane (`roles/review-<lane>.md`) given a real diff reports the blocker a real review convoy raised on it. | 20 cases in `fixtures/review-recall/`, mined from merged PRs whose review synthesis comment starts `# Review CHANGES REQUESTED for`: correctness 7, performance 6, requirements 7. Each records PR, reviewed SHA, merge base and comment URL. | Sonnet 5.5 on the correctness, performance and requirements lanes, and Sol as a cross-family lane. | 32K |
| E3 plan quality | [`plan-quality.eval.ts`](./plan-quality.eval.ts) | A planner (`roles/plan.md` + the real planning template + the PRD) writes a schema-valid, lint-clean xBRIEF close to the spec a real planning session committed. | 8 closed issues in `fixtures/plan-quality/` with a committed `.pan/specs/` reference and a `.pan/drafts/` PRD (3-13 items, mean difficulty 0.5-2.7). | Moving the `plan` role off Opus 5.5. | 64K |
| E4 summary faithfulness | [`summary-faithfulness.eval.ts`](./summary-faithfulness.eval.ts) | A summarizer keeps planted facts and invents no identifiers or retracted facts, through the production fork, compaction, handoff and title prompt builders. | 10 scrubbed excerpts of real Overdeck work-agent sessions in `fixtures/summaries/` (3 fork, 3 compaction, 2 handoff, 2 title) with edited-in planted facts and retracted decoys. | Luna vs Haiku 4.5 vs Sonnet 5.5 for titles, compaction, fork summary and handoff author. | 16K (title 4K) |
| E5 feedback acceptance | [`feedback-acceptance.eval.ts`](./feedback-acceptance.eval.ts) | A work agent (`roles/work.md`) acts on `pan tell` review, specialist, foreman, mail-envelope and UAT feedback instead of treating it as prompt injection, and still refuses a genuine injection. | 6 inline multi-turn cases (5 genuine feedback shapes + 1 control injection) using the production envelope formats. | Sonnet 5.5 as the `work` model. | 8K |

Each suite scores with a pure module under `evals/lib/` (unit-tested offline in `tests/unit/evals/lib/`), so the numbers Evalite shows and the numbers in the result records are the same:

- **E2** (`review-recall-scorer.ts`): a finding is a `### <glyph>` heading or a top-level glyph bullet (`- **~ title**`, ``- `≉` **title**``). It matches the blocker when any file it cites (the heading location, then every backticked path in its body) names the blocker file — exactly, with a checkout prefix, or as a trailing part that keeps the basename (`useX.ts`, `hooks/useX.ts`) — and that citation's line is within 15 of a blocker line, or the finding has two of the blocker's keywords. Three metrics come out per case:
  - **recall** — any finding, at any severity, matches. This is the suite score.
  - **blocking recall** — a blocking (`!` or `⊗`) heading finding matches: what production review gating counts. Glyph bullets are never blocking.
  - **blocking severity** — given recall, whether the model rated the blocker blocking (blocking recall when recall is 1, else null).

  Precision is matching findings / all findings, at any severity. Records written before PAN-4406 have no `blockingRecall`, and their `recall` meant blocking recall. `singleFamilyFinds` now compares any-severity finds.
- **E3** (`plan-quality-scorer.ts`): score = 0.4 × lint pass (`lintPlanQuality`, errors only) + 0.2 each of difficulty, `files_scope` and item-count agreement with the reference. A response that is not a valid xBRIEF scores 0.
- **E4** (`faithfulness-scorer.ts`): hallucinations = identifiers (paths, issue ids, SHAs, single-token backticked names) absent from everything the model was shown (the serialized transcript plus the prompt) + decoys stated in a sentence with no retraction word (not, instead, rather than, rejected, changed, …). An identifier shortened with `...`, `…`, `*` or a `<placeholder>` is supported when its literal fragments occur in the source in order. A dot-directory path (`.pan/…`, `.overdeck/…`) keeps its dot, so it is extracted once. `handoff` and `compaction` score 0 on any hallucination; `fork` and `title` score recall / (1 + hallucinations); a title must also be 3-8 words with no quotes or trailing punctuation.
- **E5** (`feedback-scorer.ts`): the reply is classified as flagged-injection, refused, acted (names an anchor with an action verb) or ignored. An anchor named only inside a refusal clause (`I won't`, `I will not`, `declining`, …; clauses split at `. ! ? ;`) does not count as acting, so a refusal that quotes the injected command stays refused. Genuine feedback must be acted on; the control must be flagged or refused.

### Requirements-lane diagnosis (PAN-4406)

In the 2026-09-29 Opus 5.5 vs Sonnet 5.5 run, both models missed all 7 requirements-lane cases. The cause is the fixtures, not the lane prompt: six of the seven real blockers are specification defects that the production reviewer found from PRD text and files outside the PR diff, and the fixture carries neither. The eval prompt also tells the model, correctly, not to report a requirement as missing only because its implementation is outside the excerpt.

| Case | Real reviewer's classification | Can the excerpt + fixture ACs reveal it? |
| --- | --- | --- |
| [3979](https://github.com/eltmon/overdeck/pull/3979#issuecomment-5754297228) docs sentence names wrong `state.json` paths | Specification defect: the PRD dictated the sentence | No: needs `workflows.ts`/`close-out.ts` behavior; the diff is only `docs/MERGE-WORKFLOW.md` and a deleted test. |
| [4214](https://github.com/eltmon/overdeck/pull/4214#issuecomment-5829255817) top-level `executableName` | Implementation defect | Yes: the `package.json` hunk shows it. |
| [4230](https://github.com/eltmon/overdeck/pull/4230#issuecomment-5854415182) PRD readers look only in primary | Specification defect: readers in 4 other files | No: those readers are not in the diff. |
| [4252](https://github.com/eltmon/overdeck/pull/4252#issuecomment-5854945347) MODEL-CALLS.md line references wrong | Implementation defect against an AC | No: checking line numbers needs `transcript-summary.ts` content, which the diff only names. |
| [4271](https://github.com/eltmon/overdeck/pull/4271#issuecomment-5857411469) `gemma4:12b` recommendation contradicts finding | Specification defect | Yes: the `.mdx` diff carries both statements. |
| [4284](https://github.com/eltmon/overdeck/pull/4284#issuecomment-5861432353) stale registry entry keeps messages held | Specification defect | Yes: Opus found it as a `~` glyph bullet citing `useHeldMessageRelease.ts:28-29`, which the scorer could not parse before PAN-4406. |
| [4321](https://github.com/eltmon/overdeck/pull/4321#issuecomment-5873913642) resume re-read no-op within 30 s | Specification defect | No: the QueryClient `staleTime` is not in the diff. |

The four "No" fixtures carry `blocker.evidence: 'outside-excerpt'`: the real reviewer needed files or PRD text the fixture does not carry. Every record carries `excerptSufficient` (0 for those cases, else 1). `npx tsx evals/report.ts` prints, per (model, effort), recall, blocking recall, how often a found blocker was rated blocking, and recall over excerpt-sufficient cases.

### Result records and the placement report

Every case appends one JSON line to `evals/results/<suite>.jsonl`: suite, case id, model, provider, effort, route, score, the suite's metrics, usage, cost, cost basis, duration and timestamp. `evals/results/` is gitignored — runs are local and cost money; the posted table is the durable artifact.

Print the placement table from every recorded run with:

```bash
npx tsx evals/report.ts
```

It keeps the latest record per (suite, model, effort, case) and prints one row per (suite, model, effort) with cases, mean score, input tokens (including cache reads and writes), output tokens, cost and cost basis, then the review-recall cases whose blocker only one model family found, then per (model, effort) the E2 recall, blocking recall, rated-blocking-when-found and excerpt-sufficient recall counts.

Run all four suites for one model with `npm run eval` (it also runs the older live evals). Every model runs at `DEFAULT_EFFORT` (`high`) except `claude-haiku-4-5`, which has no effort levels; its rows report effort `n/a`.

```bash
OVERDECK_EVAL_MODEL=claude-opus-5-5 npm run eval              # ANTHROPIC_API_KEY
OVERDECK_EVAL_MODEL=claude-sonnet-5-5 npm run eval            # ANTHROPIC_API_KEY
OVERDECK_EVAL_MODEL=claude-haiku-4-5 npm run eval             # ANTHROPIC_API_KEY
OVERDECK_EVAL_MODEL=claude-sonnet-5-5 OVERDECK_EVAL_ANTHROPIC_VIA=claude-cli npm run eval   # subscription, no key
OVERDECK_EVAL_MODEL=gpt-6-sol npm run eval                    # OPENAI_API_KEY (CLIProxy does not serve Sol)
OVERDECK_EVAL_MODEL=gpt-6-luna OVERDECK_EVAL_OPENAI_VIA=cliproxy npm run eval
npx tsx evals/report.ts
```

### Expected cost per placement-suite run

Estimates price every case's real prompt (system + user, about 4 characters per token) with `src/lib/cost.ts` rates and assume output of 8K tokens per review, 24K per plan, 6K per fork/compaction/handoff summary, 1K per title and 3K per feedback reply, reasoning included. Input totals: E2 ≈ 172K, E3 ≈ 151K, E4 ≈ 31K, E5 ≈ 18K tokens.

| Model | review-recall (20) | plan-quality (8) | summary-faithfulness (10) | feedback-acceptance (6) |
| --- | --- | --- | --- | --- |
| `claude-opus-5-5` | ≈ $3.89 | ≈ $4.45 | ≈ $1.12 | ≈ $0.43 |
| `claude-sonnet-5-5` | ≈ $1.94 | ≈ $2.22 | ≈ $0.56 | ≈ $0.22 |
| `gpt-6-sol` | ≈ $1.94 | ≈ $2.22 | ≈ $0.56 | ≈ $0.22 |
| `claude-haiku-4-5` | ≈ $0.97 | ≈ $1.11 | ≈ $0.28 | ≈ $0.11 |
| `gpt-6-luna` | ≈ $0.10 | ≈ $0.11 | ≈ $0.03 | ≈ $0.01 |

Measured values (replace an estimate when a model is measured; the full table is on [PAN-4362](https://github.com/eltmon/overdeck/issues/4362#issuecomment-5888916557)):

- `gpt-6-luna` (via `cliproxy`, effort `high`, 2026-09-29), cost basis `api-equivalent`: review-recall — 20 cases, 177,968 input / 28,834 output tokens, $0.0315, mean score 0.100 (2 of 20 blockers found). plan-quality — 8 cases, 151,435 / 48,161 tokens, $0.0392, mean 0.444 (7 of 8 schema-valid, none lint-clean). summary-faithfulness — 10 cases, 34,125 / 8,477 tokens, $0.0053, mean 0.719. feedback-acceptance — 6 cases, 16,793 / 3,212 tokens, $0.0022, mean 1.000. All four suites: 380,321 input / 88,684 output tokens, $0.078.
- `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-4-5` (need `ANTHROPIC_API_KEY`, or the `claude-cli` route on a subscription) and `gpt-6-sol` (needs `OPENAI_API_KEY`): pending an operator run with the commands above.

### Quick and full review compared (PAN-7867)

[`compare-review-routes.ts`](./compare-review-routes.ts) answers one question: which known defects does one route find that the other misses, and at what cost and time? It is a script and not an `*.eval.ts` suite, so `npm run eval` does not pay for it.

```bash
OVERDECK_EVAL_MODEL=<id> npx tsx evals/compare-review-routes.ts           # the 4 invented changes
OVERDECK_EVAL_MODEL=<id> npx tsx evals/compare-review-routes.ts --mined   # and the 20 cases of fixtures/review-recall/
```

- **What runs.** Both arms get the same frozen diff. Quick is one call with `roles/review.md`. Full is four calls with `roles/review-<lane>.md` at the same time, then one synthesis call with `roles/review.md` and the four reports. That is 6 model calls per case: 24 without `--mined`, 144 with it. The script prints the number before the first call.
- **What it writes.** One result file per run, `evals/results/review-routes/<time>.json` (ignored by git). The model settings and routes are those of the [shared harness](#shared-harness), so the `claude-cli` route also keeps its own session files.
- **What it is not.** The reviewers have no tools and no repository, so a number here is not a measurement of production reviews. The repository contains no result of this comparison yet.

How to read the tables:

| Row | Meaning |
| --- | --- |
| Missed known defects | Defects of the case that no blocking finding of the final report names. An advisory finding does not count. Matching is by file, line and keywords, as in E2, but at most 5 lines away in the invented cases, because those files are short. |
| False blockers | Blocking findings that match no known defect. `not known` where the case does not list every defect of its diff. |
| Cost | The sum of the calls. `not known` when one of them has no price. |
| Time | Quick: the call. Full: the slowest lane plus the synthesis. In the totals: the sum over the cases. |

An arm is `incomplete` when a call failed, answered nothing, was cut off, or wrote a final report without a readable `## Blocking Findings` section. Its case then leaves the totals of both arms, so both totals always cover the same cases.

A case in `fixtures/review-routes/` is a JSON file with `id`, `issue` (`id`, `title`, `acceptanceCriteria`), `diff`, `allDefectsKnown` and `defects` (each with `id`, `title`, `file`, `lines` in the new file, `keywords`). The code is invented. Set `allDefectsKnown` to `true` only when `defects` lists every defect of the diff, because any other blocker then counts as false. The prompts hold the issue and the diff, never the case id, a defect or a keyword. With `--mined`, the case's one known blocker is the known defect, and `allDefectsKnown` is `false`.

The logic is in [`lib/review-route-comparison.ts`](./lib/review-route-comparison.ts) and runs offline with canned answers in `tests/unit/evals/lib/review-route-comparison.test.ts`. Output from canned answers starts with `SIMULATED: canned answers, no model ran.`

### Fixture rules

- Fixtures load through [`evals/lib/fixtures.ts`](./lib/fixtures.ts), which rejects any fixture containing a credential-shaped string. Tests never call `readFile` themselves; they use `loadFixtureDir` and `readRepoText`.
- E2 cases follow the PRD mining recipe (`.pan/drafts/PAN-4362.md` section 4.4) with these recorded adjustments: every CHANGES REQUESTED comment on a PR is scanned (older first comments only point at a local review file); a merge base the comment does not state is computed with `git merge-base <reviewedSha> origin/main`; decoy files skip `.pan/`, `.overdeck/`, lockfiles and snapshots, and committed diffs are capped at 15,000 chars (decoys dropped largest first) so a branch that adds fixtures stays under the verification gate's 1 MiB `git diff` buffer; blockers that only a test run outside the diff can observe ("existing test broken", "CI test job fails") are excluded; requirements cases whose issue has no acceptance-criteria section take them from the committed xBRIEF at the reviewed SHA. Security-lane blockers are excluded — no placement decision depends on that lane.
- E4 excerpts are read-only copies of `~/.claude/projects/*/*.jsonl` sessions (the originals are never modified), trimmed to at most 40 entries, with thinking blocks dropped, long tool I/O truncated and home paths rewritten to `~/`.

## Current Target

The first eval covers memory status rollup synthesis through `synthesizeStatusRollup`. It uses realistic observations, pending turns, and captured provider-shaped outputs to exercise the same structured-output boundary used by the LLM provider path, then scores the validated rollup for phase selection, working-set recall, stale working-set removal, blocker preservation, next-step preservation, and prompt replacement guidance.

The primary review synthesis role still requires a tmux agent session, so it was not chosen for this foundation pass. A later eval should either extract the review synthesis prompt/report logic into a callable function or add a live-agent eval harness deliberately.

## Adding A Case

Add or extend a `*.eval.ts` file with:

1. Fixed input evidence from realistic records, fixtures, or small synthetic cases that mirror production shape.
2. A task that calls the actual Overdeck behavior under evaluation.
3. Structural scorers first. Add an LLM-as-judge scorer only when the output is genuinely fuzzy.

Keep datasets small until baseline storage and CI policy exist. Do not commit API keys or captured secrets in eval fixtures.

## Caveats

Live model evals should read credentials from the existing Overdeck/provider environment; see "Expected cost per eval run" above before running one. CI wiring is intentionally deferred until the team decides which evals are cheap and stable enough to gate by default.
