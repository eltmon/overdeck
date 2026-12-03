---
type: project
description: "No account Worker deploy from main and no migration 0006 until the
  npm release carrying #5858 (64ca0a8) is published (set 2026-12-02)"
created: 2026-12-03
updated: 2026-12-03
---

main contains #5859 (proof-required device rotation, merged dad3f1b on 2026-12-02). Any 'wrangler deploy' in services/account from main, even for an unrelated urgent fix, ships that rotation before clients that send current_token are on npm. Old desktop clients would then be refused on re-login.

**Why:** #5858 (client half, 64ca0a8) is live on the dashboard but not in any npm release yet (latest 0.92.2). The server half must deploy only after the release.

**How to apply:** Until a release containing 64ca0a8 is published, do not deploy the account Worker from main and do not apply D1 migration 0006. After the release: apply migration 0006 first (wrangler d1 migrations apply overdeck-account --remote), then deploy the account Worker. If an urgent account fix lands before the release, deploy it from a branch that does not contain #5859. Remove this fact once #5859 is deployed.
