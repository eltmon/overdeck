plan-digest: 879a6628ee2c533a199d4b5e9e68cad639dfa727b9e5b24ce55c06d9a3e890e8

## blocks-the-design: Long event rows are not checked

The WI-1 diff seeds `documentedCatalog()` from `documentedLists(markdown, 'properties')` and then parses only inline `property=domain` table cells ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7239/.pan/drafts/PAN-7239.md), lines 246–263). The only long event, `github_quota_sample`, has 25 properties in the contract ([telemetry.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-7239/packages/contracts/src/telemetry.ts), lines 811–837). WI-1 replaces its event-table cell with a link, which that parser never reads. Removing the entire event-table row, duplicating it, or breaking its link leaves the parsed catalog and the generated lists unchanged; the exact-output assertion also covers only the generated region. The docs check can therefore pass while the public event table loses the event, contrary to FR-3 and the WI-1 instruction to retain its Meaning cell.

Parse the event table's event names and cells separately. Require exactly one row per catalog event, and verify each long event's link points to its generated property list. Add a mutation test that removes or duplicates the `github_quota_sample` row and fails the check.
