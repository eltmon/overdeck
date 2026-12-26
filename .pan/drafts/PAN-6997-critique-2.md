plan-digest: b31898f16446292db5b6e64dde5099245e081d788fa3c55fe04d687c1dee3d5e

## blocks-the-design: An auth error does not prove version absence

The PRD calls an ENEEDAUTH/E401/E404 publish refusal proof that the version is absent (line 77), and WI-2 immediately calls `secondary_failed` for those codes (lines 205–216). But `scripts/npm-publish-retry-safe.sh`, lines 168–179, suppresses a failed `npm view` and treats an empty reply as “not listed”; the script header, lines 2–8, also documents versions held by npm that `npm view` cannot see. Thus a transient pre-publish lookup failure, or a version accepted by an earlier attempt but still held, can lead to an auth-refused publish even though the version is already on npm. The planned `failed` record then skips the wait and puts a false “Not published to npm” claim in the public release notes. Re-check auth failures as well: record `listed` if the version appears, and use “not confirmed” wording when its absence cannot be established. Add a test where the first version lookup misses, publish returns ENEEDAUTH, and the re-check lists the version.

## sharpens-framing: Release notes omit recovery pointers

FR-6 in `.pan/drafts/PAN-6997.md`, line 62, says each skipped-package kind carries its own recovery pointer. WI-3 puts recovery pointers in `GITHUB_STEP_SUMMARY` (lines 252–265), but the `GITHUB_OUTPUT` text (lines 268–279) contains only headings and package entries. WI-4 passes that output directly into the GitHub Release body, so readers of the release notes get no pointer to the bootstrap or job re-run instructions. Add the matching recovery pointer to each release-notes section, or narrow FR-6 explicitly to the job summary and specify how release readers recover.
