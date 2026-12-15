# Trust and lifecycle

Agents write drafts; a person promotes them. This page describes how okf records who wrote a page and who checked it, how a page ages, how a contradiction is kept open until someone resolves it, how code evidence is pinned to a commit, and how a write op becomes a commit. The fields come from the spec: `generated` and `verified` (spec §5.2), trust tiers (§5.3), `status` (§5.4), `stale_after` (§5.5) and actors (§7).

## Actors

An actor is the identity in `generated.by` and `verified[].by` (spec §7):

- `<producer>/<version>` for an agent or a tool, for example `claude-code/claude-opus-5-5` or `codex/gpt-5`;
- `human:<id>` for a person, for example `human:eltmon`;
- `process:<id>` for an automated process, for example `process:okf-ci`.

`okf.py verify --by` accepts only these three forms (an id starts with a letter or digit and holds no spaces). Only the `human:` prefix makes a page human-reviewed, so an agent never writes `human:` for itself.

## Drafts and status

Every page an agent writes or rewrites gets:

```yaml
generated: {by: claude-code/claude-opus-5-5, at: 2027-04-01T09:30:00Z}
status: draft
```

`<harness>` is `claude-code`, `codex`, `pi` or the harness's own name. `generated.at` changes only when the page's content changes; re-running a pass on unchanged evidence leaves it alone. A page whose claims the user dictated in the session, with their id, gets `generated.by: human:<id>` and may leave `status` out.

`status` is `draft`, `stable` (the default when the key is absent) or `deprecated` (kept for links and history). Only a person moves a draft to `stable`, with `okf.py verify`. The playbooks under `references/ops/` never run it.

## Trust tiers

The tier is derived from `verified` (spec §5.3):

| Tier | When |
| --- | --- |
| `unverified` | no `verified` entry |
| `machine-confirmed` | `verified` entries by non-`human:` actors only |
| `human-reviewed` | at least one `verified` entry by a `human:` actor |

`okf.py context`, `okf.py extract` and `okf.py review` show the tier. It is an advisory signal, not access control.

## okf.py verify

```bash
python3 <okf-skill-dir>/scripts/okf.py verify llm/lifecycle llm/schema-layer --by human:eltmon
```

`verify` appends `{by: <actor>, at: <now>}` to the `verified` list of each named concept, adds one `**Verify**` line to `log.md`, and prints a reminder to commit. It never commits: the person commits with `okf.py commit verify "<summary>"` or by hand.

- `--by` is required; there is no default actor.
- A `human:` actor sets an existing `status` to `stable`. A `deprecated` page keeps its status, and an absent `status` stays absent (it already means stable). Any other actor appends to `verified` and leaves `status` alone.
- It is all or nothing: an unknown ID, a reserved file, a Source, a path outside the bundle or a page that does not parse is `E_VERIFY_FAILED`, and no file is written.
- Only the `verified` and `status` keys change. Every other frontmatter byte and the whole body stay as they were, so a review diff shows only the promotion.

Before and after `okf.py verify llm/schema-layer --by human:alice` at `2027-04-01T00:00:00Z`:

```yaml
# before
tags: [llm-wiki]
verified:
  - by: process:okf-ci
    at: 2026-10-02T00:00:00Z
status: draft
```

```yaml
# after
tags: [llm-wiki]
verified:
  - by: process:okf-ci
    at: 2026-10-02T00:00:00Z
  - by: human:alice
    at: 2027-04-01T00:00:00Z
status: stable
```

A bare mapping (`verified: {by: …, at: …}`) becomes a two-entry list. Only a person runs `verify` with a `human:` actor, and only when they ask.

## okf.py review

```bash
python3 <okf-skill-dir>/scripts/okf.py review [--json]
```

`review` lists what awaits a person, in five groups sorted by concept ID:

1. **Drafts**: every draft, with who generated it, when, its age in days and its trust tier.
2. **Contested**: pages with a `contested` block, whatever their status, with each claim.
3. **Stale**: pages past their stale instant, with `(stale_after)` or the configured default.
4. **Failed sources**: Sources whose `captured.outcome` is not `ok`, or that have no `captured` block.
5. **Changed evidence**: pages whose `repo:` evidence changed, or `not checked: <reason>` when the code repository cannot be reached.

It ends with `next - a person reviews each page; …`, or `ok - nothing to review` when every group is empty. Exit 0 when every group is empty, 1 otherwise, 2 on a config or `OKF_NOW` error.

## Write modes and okf.py commit

Every write op (`ingest`, `author`, `study`, `sync`, `retro`, `convert`, and a person's `verify`) ends with one commit made by `okf.py commit`, and no other okf command commits:

```bash
python3 <okf-skill-dir>/scripts/okf.py commit ingest "two sources on index-first reading"
```

The subject is `okf <op>: <summary>`, and the message ends with the trailer `Okf-Op: <op>`, so `git log --format='%(trailers:key=Okf-Op,valueonly)'` lists the op of each knowledge commit. Only the bundle directory is staged and committed; a change elsewhere in the repository (a `--local` bundle sits inside its code repository) stays out of the commit.

`.okf/config.yml` `write_mode` decides where the commit goes:

| `write_mode` | What `okf.py commit` does |
| --- | --- |
| `direct` (default) | Commits on the current branch and never pushes. It refuses first when that branch is the GitHub default branch and GitHub reports it protected. |
| `branch` | Commits on a new branch `okf/<op>-<YYYY-MM-DD>` (then `-2`, `-3`, …) and switches back. Merge the branch after review. |
| `pr` | Does the same, pushes the branch to `origin` and opens a pull request with `gh pr create`. It needs `gh` signed in and an `origin` remote. |

Set `write_mode: pr` for a bundle whose default branch is protected and reviewed through pull requests; `direct` for a bundle that one person or one agent maintains. Before any git write, `commit` checks that the bundle is in a git work tree, that HEAD is on a branch, that `okf.py validate` reports no errors, and (in `branch` and `pr` modes) that the repository has a commit. With nothing to commit it prints `ok - nothing to commit`. Any failure is `E_COMMIT_FAILED`, exit 2.

## Branch protection

`okf.py commit` (in `direct` mode) and `okf.py doctor` ask GitHub whether the bundle's default branch blocks direct pushes. They read `origin`, find the default branch from `refs/remotes/origin/HEAD` (or `gh repo view`), then ask `gh api repos/<owner>/<repo>/branches/<branch>` and the repository rules. A rule of type `pull_request`, `required_status_checks` or `update` also counts as protection. Without `git`, `gh`, a GitHub origin or a readable answer the result is unknown, and an unknown never blocks a commit.

`okf.py doctor` prints the result in its `trust` section:

```
trust:
  write_mode: direct; default branch: main; protected: yes (main has branch protection)
  advice: write_mode is direct but main is protected; set write_mode: branch or pr in .okf/config.yml
  code_repo: ../example -> /home/me/example (reachable)
```

The playbooks stop at step 1 when `trust.advice` is set, because the commit at the end would be refused.

## Contested claims

When two sources disagree, keep both sides in the page's frontmatter instead of picking one:

```yaml
contested:
  - claim: A wiki of this size needs embedding-based retrieval.
    sides:
      - {source: karpathy-gist, says: Index files avoid the need for embedding-based RAG infrastructure.}
      - {source: c2, says: About 100 sources and 400K words worked without RAG.}
    noted: 2026-10-03T00:00:00Z
```

Each entry has a `claim`, at least two `sides` that each name a `source` id from `sources`, and the instant it was `noted`. The body may say the same in a `# Contested` section, so a reader sees the open question. Lint reports the page as `L_CONTESTED` and `okf.py review` lists it until it is resolved.

A contradiction is resolved by a written note, never by recency. A person, or a study pass that finds new evidence, writes a note in the body that says which side holds and why, citing the evidence, and then removes the `contested` entry. A newer source is not right because it is newer.

## Staleness

A page is stale when `now >= stale_after` (spec §5.5). A page with no `stale_after` can get a default from the config, by concept type:

```yaml
trust:
  stale_after_days:
    Module: 90
    default: 365      # every other type
```

The default is counted from the later of `generated.at` and the newest `verified[].at`, because a re-confirmation counts as current. It is computed when lint or review runs and never written into the page. Deprecated pages and Sources are never stale. A `stale_after` that is not an ISO 8601 instant is itself reported as `L_STALE`.

## Draft age and coverage

```yaml
trust:
  draft_age_days: 30   # default 30
coverage:
  topics: [billing, auth]
  quiet_days: 90       # default 90
```

A draft whose `generated.at` is more than `draft_age_days` whole days before now is `L_DRAFT_AGE`: it has waited too long for a person.

Coverage topics are the bullets under `## Coverage topics` in the root `schema.md`, plus `coverage.topics`. A concept covers a topic when the topic's slug equals the slug of one of its tags, one segment of its concept ID or its title. A topic with no covering concept, or whose newest covering `generated.at` is more than `quiet_days` days old, is `L_COVERAGE_QUIET`.

## Code evidence

A concept cites code as a `sources` entry whose resource is `repo:<path>@<sha>`: a file in the paired code repository, relative to its root, at a commit:

```yaml
sources:
  - {id: overtime, resource: "repo:src/payroll/overtime.py@4e0c0a2574"}
```

`.okf/config.yml` `code_repo` names the code repository: a path relative to the bundle root (`code_repo: ../example`), or a clone URL. A URL matches a local checkout only when the `.okf.yml` pointer's directory, or the current directory's git toplevel, has that `origin`. The environment variable `OKF_CODE_REPO` overrides both, as a path relative to the current directory. okf never clones or fetches, and the checkout must have full history (not a shallow clone).

Lint reports `L_EVIDENCE_CHANGED` for each citation whose file changed after its commit (`git log <sha>..HEAD -- <path>`), whose commit is not in the code repository, or whose file does not exist at that commit. `okf.py sync --plan` lists the same pages, plus pages citing a Source re-captured after they were generated, and `/okf sync` (`references/ops/sync.md`) rewrites them.

When pages cite `repo:` evidence but the code repository cannot be reached, lint prints `note - L_EVIDENCE_CHANGED not checked: <reason>` on stderr and reports nothing for those citations. A CI job for a separate knowledge repository without a code checkout therefore shows the note, not a failure. `okf.py lint --base` resolves the code repository once and uses it for both trees.

## The clock

Every time-dependent check (`L_STALE`, `L_DRAFT_AGE`, `L_COVERAGE_QUIET`, `okf.py review`, the `at` that `okf.py verify` writes, and the date in an `okf.py commit` branch name) reads now from the environment variable `OKF_NOW` when it is set and not empty, otherwise from the system clock in UTC. `OKF_NOW` is an ISO 8601 instant, for example `OKF_NOW=2027-04-01T00:00:00Z`. Any other value is `E_NOW_INVALID`, exit 2. Tests and reproducible reports set it.

## Lint codes

All five are advisory; none is in the default `lint.gate`.

| Code | Meaning |
| --- | --- |
| `L_STALE` | a concept is past its `stale_after` instant, or the configured default |
| `L_DRAFT_AGE` | a draft is older than `trust.draft_age_days` |
| `L_CONTESTED` | a concept has a contested claim, or a `contested` block of the wrong shape |
| `L_COVERAGE_QUIET` | a coverage topic has no concept or no recent update |
| `L_EVIDENCE_CHANGED` | a cited `repo:<path>@<sha>` changed in the code repository since that commit |
