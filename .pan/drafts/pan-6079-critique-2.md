plan-digest: 2a86e9017cfd8a482625611a3ec2f7d79598c687f5e4b2780e661bfb0cfcb59c

## sharpens-framing: desktop staging checks only one bundle

PRD WI-8 (`.pan/drafts/pan-6079.md`, lines 250-265) says staging copies all three bundles but its preflight checks only `record-cost-event.js`. The xBRIEF acceptance criterion also expects three files while its verification command is only `node --check`; neither verifies `gh-issue-trailer-hook.js` or `semgrep-edit-hook.js`. The existing package mapping (`apps/desktop/package.json`, lines 71-86) ships whatever is in staged `cli/`, and `apps/desktop/scripts/prepare-server-resources.mjs`, lines 409-420, stages that tree. A partial `dist/hooks/` with the cost bundle present would therefore produce a desktop package missing the other hooks. Check all three names in the staging preflight and assert all three appear in `cli/hooks/` after staging.

## sharpens-framing: missing-bundle warning hides deployed drift

PRD WI-5 (`.pan/drafts/pan-6079.md`, lines 176-184) adds an early return when any built bundle is missing. The current `checkDeployedHooksDrift` checks hook status afterward (`src/cli/commands/doctor-hooks-drift.ts`, lines 34-58), including a special fix for a frozen reload generation at lines 43-57. With one unbuilt bundle and a stale shell hook, the proposed early return never reports the stale hook or its generation-specific fix. Keep the missing-bundle warning, but combine it with the drift result or add a separate doctor check so both problems remain visible.
