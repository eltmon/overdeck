plan-digest: e577c436deafb1e470b944d00aa87d8db3bb8b53cc44943774840d8d435a9d79

## blocks-the-design: Pending-input title lookup uses the wrong key

WI-5 changes only `usePendingInputAnnouncements.ts` and assumes `issueTitleById[a.issueId]` supplies a cached title. The map is built in `src/dashboard/frontend/src/App/hooks/usePendingInputDialogs.ts:35-41` with `map[issue.id] = issue.title`, while `AgentSnapshot.issueId` is an issue identifier such as `PAN-5604` (`usePendingInputAnnouncements.test.tsx:26-30`). The live GitHub issue rows have `id: github-${owner}-${repo}-${number}` and `identifier: PAN-<number>` (`src/dashboard/server/services/issue-data-service.ts:1171-1178`); Linear rows likewise preserve a separate `id` and `identifier` (`issue-data-service.ts:1515-1518`). Thus the new formatter receives `undefined` for normal issues and the pending-input toast still shows only the ID. The repository already has an identifier-based lookup in `src/dashboard/frontend/src/lib/selectors/issueIndex.ts:12-18`. Change the WI-5 map to key by `issue.identifier` (or use that existing lookup) and add an integration-level test with distinct `id` and `identifier`, rather than injecting a hand-built `issueTitleById` map alone.

## blocks-the-design: Global idempotency check can leave the first mention bare

WI-1 prescribes `if (text.includes(`${id} (${truncated})`)) return text`, while Decision 5 and FR-1 require the title after the **first** standalone issue ID. For `PAN-6038 failed; PAN-6038 (Browser stream protocol) retried`, the prescribed check returns the whole string unchanged because the second mention is stamped; the first mention stays bare. The spoken check has the same global `includes` shape. Inspect only the suffix immediately after the first matched ID when deciding whether it is already stamped, and add a repeated-ID test for both written and spoken forms.

## footnote: Short-title documentation examples show a false ellipsis

WI-4 and WI-6 prescribe examples such as `PAN-6038 (Browser stream protocol…)`, while Decision 6 and the WI-1 example table say `Browser stream protocol` remains unchanged because it is under 60 characters. Use the exact short-title output in those docs, or supply an actual title longer than 60 characters for the ellipsis example.
