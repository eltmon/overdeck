plan-digest: 944a83c0e8a48e248b94328c0a7b0ee175c62d6d2b57b1f358b951750c094e41

## sharpens-framing: Heavy is a conservative path class

The proposed Keys text says files under `tests/e2e/`, `tests/playwright/`, or with `.slow.test.ts` start a browser or Vite harness. The PRD itself identifies three light `tests/e2e/*.test.ts` files; `tests/e2e/handoff-planning-complete.test.ts:9-16` is a single assertion and starts neither. `tests/integration/cli/join-cold-start.slow.test.ts:1-24` exercises a CLI and Miniflare rather than a browser or Vite harness. The path split still solves the reported pollution. Change the Keys text to say these paths *may* start expensive harnesses and are conservatively grouped under `heavy`; leave the classification rule unchanged.
