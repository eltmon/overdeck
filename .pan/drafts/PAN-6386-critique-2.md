plan-digest: eda12dd431a2ab41823492dd23b48e6d55ecaacf61a67e72f0dc624ba1db55de

## blocks-the-design: A terminated long line produces an empty tail

[PRD §5.3](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6386/.pan/drafts/PAN-6386.md), lines 306–320, drops through the first newline whenever the 16 KiB read window starts inside a file. For a file containing 20 KiB of `x` followed by `\n`, that newline is the window's final byte. I reproduced the specified steps with `node -e`: `{"fileBytes":20481,"start":4097,"windowBytes":16384,"firstNewline":16383,"keptBytes":0}`. The resulting tail is empty even though the file has 20 KiB of output. The card's "No output yet" fallback applies only when `outputBytes === 0` ([PRD §5.7](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6386/.pan/drafts/PAN-6386.md), lines 507–509), so this case renders a blank live box. The existing WI-3 test covers a 20 KiB line *without* a newline and misses this case.

When dropping the partial line would leave no visible bytes, keep a UTF-8-safe suffix of that line within the 4,096-byte limit. Add a test for a long line followed by a newline, as well as the existing unterminated-line test.
