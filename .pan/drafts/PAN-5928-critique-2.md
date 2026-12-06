plan-digest: 7149c897530a76148ba8b5bca64723f25703cfbe0b7cafc513afc802cf999879

## blocks-the-design: Workspace scan accepts non-spec files

WI-1 extracts the current filename regex into `specIssuesIn` and applies it to workspace specs. The regex at `src/lib/backlog/lookups.ts:43` does not check the extension: running it on `2026-12-03-PAN-7-plan.xbrief.json.tmp` and `2026-12-03-PAN-7-not-a-spec.txt` returns `PAN-7` for both. The existing filename authority, `parseXBriefFilename` at `src/lib/xbrief/lifecycle.ts:94-111`, rejects both because they are not xBRIEF filenames. As written, a workspace with only a temporary or unrelated file under `.pan/specs/` gains `planned:true` and the Details control says `✓ has spec + tasks` although no spec exists. Keep the current main scan's compatibility behavior (`src/lib/backlog/__tests__/lookups-no-loss.test.ts:15-24`) and require a recognized xBRIEF filename in the new workspace fallback. Add a workspace test containing only a matching-prefix `.tmp` or `.txt` file.

## blocks-the-design: List marker still claims ready for work

WI-2 makes the sequence node's top-level `ready` true for an in-flight workspace spec, and WI-7 relabels only `BacklogDAG`. The sequence list also consumes `node.ready`: `src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:737-739` displays a checkmark whose tooltip says `Has spec — ready for work`. An in-flight issue is explicitly ineligible for pickup (`src/lib/backlog/pickup.ts:115-124` requires `!s.inPipeline`). Update that tooltip to describe plan existence, consistent with the list header's `✓ planned` legend at `BacklogSequencerPage.tsx:638`, and cover the list marker in a page test.

## sharpens-framing: hasPrd has visible consumers

The PRD Non-goals and xBRIEF say `/api/backlog/sequence` `hasPrd` has no frontend consumer. `src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx:161,171,488-489,560-563,734-736` uses it for a count, a filter, and a `P` marker; `src/dashboard/frontend/src/components/backlog/BacklogDAG.tsx:162,232` renders PRD chips. The existing main-only scan at `src/dashboard/server/routes/backlog.ts:88-92` misses workspace-only drafts (for example PAN-5846's draft is in its workspace and absent from main, checked with `rg --files`). If `hasPrd` stays out of scope, change the non-goal to acknowledge these visible indicators and the deliberate main-only behavior, so the implementer and reviewer know the limitation.

## footnote: Acceptance criterion names the wrong sequence root

PRD AC-WI-3 says its route test covers the “sequence gate from the resolved root,” but WI-3 and the test case at `.pan/drafts/PAN-5928.md:174-207` explicitly keep `gate`, `planning`, and `inSequence` on `process.cwd()`. Change AC-WI-3 to “sequence gate from the dashboard cwd root.”
