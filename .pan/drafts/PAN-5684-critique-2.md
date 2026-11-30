plan-digest: 71fbf610fcc58855cbee394884f574b604f9fee42ef0a5f1eccdb99c22a7c5c9

## blocks-the-design: Flywheel key assertion contradicts the key function

The PRD's WI-1 test case (lines 264–266) and xBRIEF `selector-flywheel-items.ac1` expect `flywheel:merge-pan-12` for the text `Merge PAN-12 needs you`. But `needsYouItemKey()` in `packages/contracts/src/flywheel-derived.ts`, lines 91–94, returns the lower-cased **full label**: `merge pan-12 needs you`. WI-1 also changes the test `row()` helper to use that function by default, and the proposed selector uses `flywheel:${row.key}`. Those instructions cannot all pass together; changing the selector to satisfy the assertion would give it a key different from the Flywheel row's canonical key. Change both assertions to `flywheel:merge pan-12 needs you`.

## sharpens-framing: Issue-id fixture update needs to cover overridden keys

The PRD's WI-2 says to add `issueId` to the existing `issue:PAN-1` fixtures. In `src/dashboard/frontend/src/lib/simple/needsYouCards.test.ts`, lines 48–56, the shared `item()` fixture defaults to `key: 'issue:PAN-1'`, but tests override that key with `issue:PAN-2`, `issue:PAN-404`, `conversation:x`, `decision:y`, and `flywheel:z` (lines 85–86 and 109–116). Adding `issueId: 'PAN-1'` to the shared default would make those fixtures claim the wrong issue and invalidate the new `issueIdOfItem()` behavior. Specify that the fixture derives `issueId` from its effective issue key, or pass the matching field explicitly for each issue fixture while leaving non-issue fixtures without it.

## sharpens-framing: Simple-page test cannot seed its current query client

The xBRIEF `mount-asks-simple-issue-page` asks `simple-pages.test.tsx` to seed the Flywheel status cache before rendering. Its `renderWithProviders()` helper creates a private `QueryClient` on each call and returns only Testing Library's render result (`src/dashboard/frontend/src/components/simple/simple-pages.test.tsx`, lines 73–80). A cache seeded in a separate client will not reach `SimpleIssuePage`. Add a WI-5 step to let the helper accept a pre-seeded `QueryClient`, or render this case with an explicit provider around the page.

## sharpens-framing: Architecture doc instruction still says same-origin in-app

D4 and FR-1 require every target, including same-origin URLs, to open with `window.open(target, '_blank', 'noopener,noreferrer')` (PRD lines 85–86 and 126–131). Yet WI-6 instructs the author to write that `open()` opens a target "same origin in-app, otherwise a new tab" in `docs/DASHBOARD-ARCHITECTURE.md` (PRD lines 426–431). That would document the behavior the round-1 critique explicitly removed. Replace the phrase with "opens every target in a new tab" in WI-6 and the corresponding xBRIEF docs item.
