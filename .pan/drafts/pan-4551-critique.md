plan-digest: 01cfaf25f6755ae5f73be39baf65147dc82ff1f8792a3f258a59f37295314183

## sharpens-framing: Breaking-change evidence lacks affected files

The request calls for every applicable breaking change **with the files affected**. WI-7 in `.pan/drafts/pan-4551.md`, lines 240–242, asks for the table of breaks and what was done; `docs-record.ac4` likewise requires one row per PRD change with findings and handling, but no affected paths. The PR could satisfy that criterion without the requested `git grep` inventory. Add affected file paths (or an explicit no-use result) to each PR row and to `docs-record.ac4`.

## sharpens-framing: The claimed 204 test does not exist

`.pan/drafts/pan-4551.md`, line 250, says `ws-rpc-message.test.ts` covers a 204 answer. Rechecking `rg -n 'status: 204|\b204\b|HttpServerResponse\.toWeb' src/dashboard/server/__tests__/ws-rpc-message.test.ts src/dashboard/server/ws-rpc-message.ts` found only `toWeb` at test line 226 and implementation line 46. The test's response is asserted as status 200 at lines 224–226. If a 204 can reach this handler, add a 204 case; otherwise mark this release change as inapplicable instead of claiming coverage.

## footnote: The key-order examples hash other values

`.pan/drafts/pan-4551.md`, lines 251–253, points to four files for decoded-key ordering and says to sort keys before hashing when needed. In `routes/context.ts`, line 264, the hash takes file content; in `agent-page-ops.ts`, line 138, it takes screenshot data; in `query-expansion.ts`, lines 165–178, the cache key comes from input fields before the decode at line 117; and in `http-source.ts`, line 126, it takes a raw account ID. None hashes a decoded object. Replace those examples with an actual decode-to-hash path, or record that this release change has no affected path.

```json coverage
[
  { "id": "stable-single-pins", "result": "covered", "item": "effect-422", "criterion": "effect-422.ac1" },
  { "id": "install-runtime-consistency", "result": "covered", "item": "effect-422", "criterion": "effect-422.ac2" },
  { "id": "effect-api-compatibility", "result": "covered", "item": "effect-422" },
  { "id": "effect-facade-conventions", "result": "covered", "item": "docs-record", "criterion": "docs-record.ac1" },
  { "id": "language-service-diagnostics", "result": "covered", "item": "docs-record", "criterion": "docs-record.ac1" },
  { "id": "green-verification", "result": "covered", "item": "docs-record", "criterion": "docs-record.ac2" },
  { "id": "packed-cli-and-dashboard", "result": "covered", "item": "docs-record", "criterion": "docs-record.ac3" },
  { "id": "upgrade-docs-and-changelog", "result": "covered", "item": "docs-record" },
  { "id": "breaking-change-account", "result": "same-as", "behavior": "breaks-listed" },
  { "id": "beta-lint-protections", "result": "covered", "item": "flaw-guards" },
  { "id": "upgrade-scope", "result": "excluded", "nonGoal": "No Blood work and no other migration follow-up." }
]
```

```json expected-behaviors
[
  {
    "id": "stable-single-pins",
    "expected": "Every workspace uses the exact stable targets for all seven named packages, with matching catalog entries and an updated bun.lock; SQL stays catalog-only unless already used.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Bump all seven packages together, keeping single-version pinning: one exact version per package across every workspace, catalog entries updated, `bun install` then commit `bun.lock`."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "effect-422",
      "criterion": "effect-422.ac1"
    }
  },
  {
    "id": "install-runtime-consistency",
    "expected": "A frozen Bun install succeeds, peer ranges are compatible, and the workspaces share one physical Effect runtime.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Confirm peer ranges and one physical Effect runtime across the workspaces."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "effect-422",
      "criterion": "effect-422.ac2"
    }
  },
  {
    "id": "effect-api-compatibility",
    "expected": "Effect APIs used by Overdeck work after the upgrade across contracts, ACP, server, strict frontend, platform, HTTP/RPC, and Schema code.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Fix the breaks in one PR."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "effect-422"
    }
  },
  {
    "id": "effect-facade-conventions",
    "expected": "The upgrade adds no forbidden Effect façades and the façade lint check does not regress.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Keep the repo's Effect conventions: `docs/EFFECT-BRIDGING.md` (no new façades; `npm run lint:effect-facades` must not regress)"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs-record",
      "criterion": "docs-record.ac1"
    }
  },
  {
    "id": "language-service-diagnostics",
    "expected": "New language-service diagnostics are fixed or recorded under the existing ratchet, without wholesale suppression.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Any new diagnostics the newer language service reports are fixed or ratchet-recorded per that doc, never silenced wholesale."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs-record",
      "criterion": "docs-record.ac1"
    }
  },
  {
    "id": "green-verification",
    "expected": "Typecheck, lint, build, touched tests, and the full PR CI suite pass for the upgraded code.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "`npm run typecheck`, `npm run lint` and `npm run build` pass; `lint:effect-facades` and the diagnostics ratchet do not regress."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs-record",
      "criterion": "docs-record.ac2"
    }
  },
  {
    "id": "packed-cli-and-dashboard",
    "expected": "The packed CLI runs through a clean npx and prints its version, while the bundled dashboard runs under Node 22 without leaked Effect external imports.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Exercise the packed CLI and bundled dashboard under Node 22 via admitted gates or CI"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs-record",
      "criterion": "docs-record.ac3"
    }
  },
  {
    "id": "upgrade-docs-and-changelog",
    "expected": "Effect bridging and diagnostics documentation reflects changed APIs or counts, and the upgrade has a changelog fragment.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "update `docs/EFFECT-BRIDGING.md` and `docs/EFFECT-DIAGNOSTICS.md` where APIs or ratchet counts change, and add a changelog fragment using the current repository convention."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "docs-record"
    }
  },
  {
    "id": "beta-lint-protections",
    "expected": "Beta-specific lint restrictions are checked against stable Effect and retained when their reason still applies.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Check the beta-specific lint restrictions from #7803 against the new release. Preserve protections unless the reason has gone away."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "flaw-guards"
    }
  },
  {
    "id": "upgrade-scope",
    "expected": "The Effect upgrade stays in one PR, with Blood and migration follow-ups kept separate.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Keep Blood and migration follow-ups separate."
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: No Blood work and no other migration follow-up."
    }
  }
]
```
