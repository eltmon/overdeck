plan-digest: 92822bc1f106c4e04fe51c7d619e31408315255d20baaf4267b4fbc4c116fd87

## sharpens-framing: qualify the private-root claim

The PRD says the new root is outside “every isolated agent's write roots” in WI-1 and WI-5, and the proposed module header says “no agent can plant or swap an entry there.” That only holds for the default policy: `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6257/src/lib/agent-isolation/policy.ts`, lines 138–140, appends `extraAllowWrite`, and lines 306–314 add the workspace and `input.extraAllowWrite` to a launch's write roots. The PRD itself excludes an `allow_write` entry covering `~/.overdeck/browser` and an Overdeck home under `/tmp`. Qualify the helper header and documentation as “outside the default isolated-agent write roots,” with those exclusions stated nearby. Keep the default-roots test as written.

## footnote: preserve the bridge operation order in the architecture doc

`/home/eltmon/Projects/overdeck/workspaces/feature-pan-6257/docs/BROWSER-ARCHITECTURE.md`, lines 1062–1069, currently says home stages upload bytes and then runs the access gate. `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6257/src/dashboard/server/services/browser-bridge-client.ts`, lines 127–135, runs the access gate before staging, and WI-4 preserves that order. When WI-5 updates the staging path, reorder that sentence to describe the actual sequence.
