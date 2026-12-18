---
type: project
description: The test-skip gate fails any added .skip, .only or skipIf, and
  lint:source-introspection fails new tests that read source files; branch assertions instead
created: 2026-12-18
updated: 2026-12-18
---

Two gates reject common test shortcuts. The test-skip gate (src/lib/cloister/test-skip-gate.ts) fails any added it.skip, it.only, it.skipIf(...), describe.skipIf(...), xit, xtest or xdescribe in the branch diff, even a platform guard, and no waiver covers it. Removed it()/test() calls are balanced across the whole diff; a test file deleted with its subject module is exempt; an operator can waive a net removal with pan review waive-test-removal <id> --reason "...". Separately, npm run lint runs lint:source-introspection (scripts/lint-source-introspection.sh): a new test file that reads a source file and matches its text fails unless it is listed in scripts/source-introspection-baseline.txt; the script's --update mode only lowers or drops rows.

**Why:** each of these cost a full verification round on earlier issues. Older source-reading tests are baselined, so copying one looks safe and is not.

**How to apply:** test wiring through runtime behavior. For platform-specific code, run the test on every platform and branch the assertions (if (process.platform === 'linux') ... else expect a no-op). Before pan done, run bash scripts/lint-source-introspection.sh and grep your diff for skipIf, .skip and .only.
