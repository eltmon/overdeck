plan-digest: 8507c7b71f209f1d6cdf62b02b6f37b2152c20084685e13a2fe1ba8387b8f5a6

## blocks-the-design: warm-up diagnostic can lose to the hook timeout

The PRD says the custom error “always fires before the 90 s hook timeout” (PRD lines 218–228), and the xBRIEF makes that error an acceptance criterion. But `tests/e2e/participant-roster.spec.ts` lines 129–167 initialize Vite, start the server, launch Chromium, and create the screenshot directory in the same `beforeAll` before the proposed 60 s deadline starts. If those steps take more than 30 s on a loaded CI runner, Vitest's 90 s hook timeout fires during `page.goto` before its 60 s timeout can be caught. The failure then omits the harness URL and PAN-6532, contrary to FR-3. Put server/browser setup in a separate hook with its own timeout, then give the warm-up hook its full 90 s budget for the 60 s page deadline and diagnostic error.
