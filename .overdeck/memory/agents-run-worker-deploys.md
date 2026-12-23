---
type: feedback
description: The operator does not run deploys; agents run wrangler deploy, D1
  migrations and Worker secret puts for overdeck.ai Workers themselves
created: 2026-12-21
updated: 2026-12-21
---

Operator, 2026-12-21 (PAN-6928): "I dont do deployments thats what YOU do for me!!!" after being asked to run `wrangler deploy` for overdeck-account and overdeck-connect.

**Why:** docs/CONNECT-SERVICE.md and docs/ACCOUNT-SERVICE.md still say `wrangler deploy`, rollback and D1 migrations are operator-only, so agents kept handing the operator a command list. The operator wants the agent to run them.

**How to apply:** for an approved rollout, run the read-only preflight (deployments status, pending migrations, commit range), `npm run build:dry`, then the migrations and deploys in the documented order yourself, with a `--message` naming the issue and main sha, and verify with the live-check and smoke scripts. Ask the operator only for things that need their own login (an Atlassian/GitHub console sign-in, accepting terms) or a real product choice.
