---
scope: universal
---
### PRD / spec authoring — write for the cheapest model that will execute it

PRDs, specs, and plans (`<planHome>/.pan/drafts/<issue>.md`) are executed by
implementation agents that may run on cheaper or smaller models than the one
that wrote the plan. Ambiguity in the spec becomes wrong guesses in the diff.
Author every plan so it can be executed without re-research or judgment calls:

- **Implementation detail belongs in the PRD — this is deliberate.** An Overdeck
  PRD is also the implementation brief: the chosen approach, exact file paths, and
  what is easy to get wrong. The executor is a model that cannot fill gaps from
  taste and tribal knowledge, so the *how* must be on the page. (`pan plan` then
  mechanically lowers the PRD into an xBRIEF.)

- **Length follows the change.** At most 80 non-blank lines under 300 changed
  lines, 140 for 300 to 899, 200 for 900 and more.
- **A glossary only for terms the reader cannot know.** Define them first.
- **Verified references.** Exact file paths and line numbers for every claim,
  checked against the codebase at writing time — never cited from memory. Where a
  line number may drift, also quote the code to search for.
- **A snippet only for** a signature, a schema, a query or a line that is easy to
  get wrong, in the codebase's own style.
- **Numbered work items**, each carrying: what/why, the exact files and functions
  touched, the changes, and the named tests that prove it.
- **Numbered requirements.** Functional requirements are labeled FR-1, FR-2, …; non-functional NFR-1, …, in a ## Requirements section. Plan items reference them via metadata.traces. Never renumber existing IDs in a revision: retire one by making `Retired` the first word after its ID (`- **FR-3** Retired 2026-12-21: <why>`), which stops `pan plan finalize` asking for a trace. Never start a live requirement with that word.
- **Decisions made in the doc.** State decision rules plainly ("a model change, a
  harness change, or both ⇒ fresh session"). If a step genuinely requires live
  verification, mark it as an explicit **implementation checkpoint** with a stated
  fallback — never leave it implied.
- **Name intersecting repo rules** (fake timers for delay tests, async-only
  primitives, style guides) in one line each. Do not assume the executor recalls
  them.
- **Documentation is a required work item.** Every PRD MUST include a numbered
  work item that adds or updates the docs the change touches — user-facing pages
  (Mintlify `configuration/…`, `reference/…`), developer docs (`docs/…`), the
  relevant `CLAUDE.md`/rule sections, and inline module headers. New or changed
  behavior that ships without a docs update is incomplete work, not a follow-up.
  Name the exact doc files in the work item and give it a matching acceptance
  criterion. If the change genuinely alters no documented surface, say so
  explicitly in the doc rather than omitting the item.
- **Acceptance criteria** that map 1:1 to work items and are mechanically
  checkable: only in the xBRIEF when you also write it, otherwise in the PRD.

The test before finalizing: *could a model that cannot re-derive context execute
each work item from this text alone?* If any step requires judgment, either make
the decision in the document or mark the checkpoint with its fallback.
