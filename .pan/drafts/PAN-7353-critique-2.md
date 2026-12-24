plan-digest: 497faa32e790415e871550128f85a7f8355811a944f4dc22baadb7a2bbc4ea15

## blocks-the-design: Body-linked open pull requests can be missed

The PRD's D4 (`.pan/drafts/PAN-7353.md`, line 46) deliberately drops the body check, and WI-1's live GitHub read (line 70) requests no `body`. Yet the existing close-out rule treats `saysPartOfIssue(pr.body, issueId)` and `isPlanPullRequestBody(pr.body, issueId)` as ownership (`src/lib/lifecycle/close-out-holds.ts`, lines 167–171); its read includes `body` (line 120). A generic-branch, generic-title PR whose body says it belongs to the issue remains open, while the proposed start door judges the earlier merged PR sufficient and releases the dependent. Add body/description to the live GitHub/GitLab open reads and apply the existing body-reference predicates; test a body-only open PR. If cached book reads cannot carry that fact, specify how they avoid claiming it is startable.

## blocks-the-design: The merge proof disappears after the listing window

WI-1's `peekMergeLanding` (`.pan/drafts/PAN-7353.md`, line 95) reads only the last settled listing and a process-local map. The existing GitHub closed read retains only 100 rows (`src/lib/overdeck/pr-listing.ts`, line 274), and the PRD says those rows covered 12 hours (line 15). After a restart with a still-open prerequisite whose merge is older than that window, neither source contains the merge. The book keeps the dependent waiting, so the Flywheel does not reach the live start door, even though that door could prove the merge. Use an existing direct per-branch reader as the basis for a throttled background lookup on a listing miss (`readMergedPullRequestForBranch`, `src/lib/overdeck/pr-listing.ts`, lines 283–307, or `findMergedArtifact`, `src/lib/forge.ts`, lines 340–477); make negative results refreshable and keep the book read nonblocking. Test a cold process with a merged PR beyond the listing window.

## blocks-the-design: The positive memo ignores the merge target

WI-1 (`.pan/drafts/PAN-7353.md`, lines 95–96) stores merged proofs by issue ID alone, then turns a later `not-merged` listing verdict into `merged`. The target branch is part of the rule (D2, line 44), and `defaultBranchForRepo` reads the current configured branch (`src/lib/project-repos.ts`, lines 105–118). If that branch or the issue's repository changes, an earlier proof against the old target still releases the dependent in book reads; the fresh start door then refuses it. Key the positive proof by repository, source branch and target branch, and test a target change after the memo is populated.

## sharpens-framing: A cached page cannot guarantee start-door parity

FR-5 (`.pan/drafts/PAN-7353.md`, line 35) promises that an item shown as "Starts next" will not be refused for a merged prerequisite. NFR-1 and D6 (lines 37 and 48) intentionally use a last-settled PR listing for book reads and a live open-PR read at the door. A second PR opened after the listing settled is absent from the page's eligibility facts but present at the door, so the promise fails even if both readers implement identical matching rules. State that the page and `orderBook.startable` are provisional cached views and the door is authoritative, or add an event-backed freshness rule that can support the guarantee; test the newly opened PR case across both reads.
