plan-digest: 1dd91f17a1e0dcec93f3368560bfc8ee45e183cac96ff2374e71ff9b44a3987e

## blocks-the-design: GitHub member candidates reach the wrong gate PR

The plan's WI-6 discovers GitHub member PRs, then calls `evaluateGate(key)` with only the issue ID (`.pan/drafts/PAN-5789.md`, lines 355–379). The default gate calls `getPrFacts(issueId, {}, …)` (`src/lib/cloister/merge-gate.ts`, lines 136–146). That read resolves a GitHub PR through the project's single `github_repo`, then falls back to GitLab members (`src/lib/cloister/pr-facts.ts`, lines 655–680; `src/lib/tracker-utils.ts`, lines 130–143). It cannot identify the GitHub member PR whose head caused the refresh. In a Linear/GitLab polyrepo such as MYN, it can judge a GitLab MR or no PR, so the listed GitHub head remains without a gate answer despite a reported refresh. The repository already has `readGitHubMemberPrFacts(issueId, url)` for this exact member lookup (`src/lib/cloister/github-member-pr-facts.ts`, lines 1–35).

Smallest change: carry the candidate PR's URL or repo and number into the gate evaluation, use the existing member-specific facts reader, and test that the gate records an answer for the *listed member head*. An issue-ID-only gate-call assertion does not prove this.

## blocks-the-design: GitLab refresher still lists no MRs

FR-1 says the polyrepo listing reads each writable member by its own forge, including GitLab (`.pan/drafts/PAN-5789.md`, line 88). FR-10 and WI-6 then make the refresher's default call use `{ forges: ['github'] }` (`.pan/drafts/PAN-5789.md`, lines 97 and 355–359). For a GitLab-only polyrepo, the production refresher therefore gets an empty list and reads no member MR, which preserves the issue's “get nothing” behavior even though it stops the wrapper-root error. `mrFromGlabRow` produces `reviewState: 'none'` and `checks: 'pending'` when the listing lacks approval and pipeline fields (`src/lib/overdeck/gitlab-mr-listing.ts`, lines 58–77), explaining why merely removing the filter would still not refresh approval.

Smallest change: reconcile the issue's GitLab refresher objective with FR-10 before implementation. Either include the member-specific GitLab facts needed to select and refresh MRs in this plan, or explicitly narrow the deliverable to stopping wrapper-root reads and seek the operator's decision on leaving GitLab approval refresh for the follow-up.
