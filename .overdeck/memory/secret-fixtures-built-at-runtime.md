---
type: project
description: GitHub push protection rejects fake Slack-style tokens in test
  fixtures and blocks the whole branch; build secret-shaped strings at runtime
created: 2026-12-18
updated: 2026-12-18
---

GitHub push protection on eltmon/overdeck scans every commit in a push. A test fixture with a fake Slack bot token written as one literal was rejected as a real secret (GH013 "Push cannot contain secrets"). Once such a commit exists, a later commit that removes the literal does not help, because the push still contains the first commit. Only the operator's unblock link or a history rewrite clears it, and work agents may not rewrite history. The repo's fixtures build these strings at runtime, for example tests/unit/lib/secret-redaction.test.ts joins the parts with ['xoxb', '1234567890', ...].join('-').

**Why:** a blocked branch stalls every later push, so pan task done and pan done stall too.

**How to apply:** never write a secret-shaped literal in a fixture; assemble it with join at runtime. If a push fails with GH013, do not reset. Fix the fixture in a new commit, send the unblock link to the operator or orchestrator, and keep working locally.
