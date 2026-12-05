plan-digest: ff40668d2a7c8b3a47849e4466c79903b0871cdc3d66847c70aa79cab4462ce0

## blocks-the-design: Returning to Pipeline can show stale spend

`src/dashboard/frontend/src/App/AppRoutes.tsx:162-168` unmounts `PipelineView` when the user leaves its tab. The proposed hook then unsubscribes from cost events. The app sets a 30 s `staleTime` (`src/dashboard/frontend/src/main.tsx:57-63`), and the installed TanStack Query observer skips a mount fetch while cached data is fresh (`node_modules/.bun/@tanstack+query-core@5.103.2/node_modules/@tanstack/query-core/build/modern/queryObserver.cjs:432-449`). Its interval starts on subscribe and first runs 60 s later (`queryObserver.cjs:56-61,264-273`). Thus: fetch $10, leave Pipeline, record an eventless $5 row, return within 30 s. The proposed `useRollingSpend` renders cached $10 and does not request the $15 total on return. This contradicts FR-3's freshly opened page result and WI-4's promise to refresh on return; the planned tests only mount with an empty query cache.

Require a fetch whenever Pipeline mounts, and suppress cached data until that mount's fetch settles (setting `refetchOnMount: 'always'` alone still renders cached data during the fetch). Add a remount test that reuses one `QueryClient`, changes the mocked server total while the hook is unmounted, and verifies both the request and displayed result on return.
