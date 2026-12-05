---
type: feedback
description: "PAN-6035 browser epic: porting Orca and t3code code directly is
  pre-approved (operator 2026-12-05); keep Ported-from + upstream SHA headers"
created: 2026-12-05
updated: 2026-12-05
---

For the PAN-6035 browser epic and all its children (PAN-6036 to PAN-6052), the operator approved porting code directly from Orca (stablyai/orca, MIT) and t3code (pingdotgg/t3code, MIT) on 2026-12-05. This overrides the case-by-case ask in the operator memory verbatim-external-code-needs-operator-ok for these two sources in this epic.

**Why:** the operator wants Overdeck to benefit as both projects evolve, so ported code should stay close to upstream and be re-syncable.

**How to apply:** port where it makes sense instead of rewriting; port from current upstream origin/main; keep the header '// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)' or '// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)' plus one '// upstream: <path> @ <sha>' line per source file; list each port in docs/research/browser/UPSTREAM.md. Other outside projects still need the operator's per-case decision.
