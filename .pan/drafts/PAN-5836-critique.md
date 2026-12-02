plan-digest: 1c3b2fd2c6745a32044f7e0db0ac3f68712adcbdc193e8076c076972560693c4

## blocks-the-design: the above-40 finding has no signal

The PRD's D4 and FR-2 call a future high-mode Linux pid-net above 40 a finding, but WI-1 sets the only verdict budget to 50 and changes no decision or reporting logic. `scripts/bare-host-smoke/result.mjs`, lines 115–116, marks every value `<= budget` as passing. I replayed a high-mode value of 41 through `decideIdle` with budget 50 and got `{ "value": 41, "pass": true }`; the CI job in `.github/workflows/ci.yml`, lines 108–127, only runs the smoke, so 41–50 produces no failing check or other signal. Add an explicit CI-visible signal or a required inspection step for 41–50, or change D4 to say it is an advisory observation that the plan does not detect.

## sharpens-framing: the calibration comment calls traced IDs untraced

WI-1's required comment at `.pan/drafts/PAN-5836.md`, lines 269–270, says the 26–45 IDs in steady windows have “none of it traced,” and WI-1 step 3, lines 285–286, says no traced call accounts for them. The same PRD's Evidence A, lines 90–95, records six traced `ps`/`getconf` calls in a 37-ID window and about 25 IDs the calls do not explain. `scripts/bare-host-smoke/result.mjs`, lines 34–62, already counts those calls. Change the prescribed wording to say that *most* of the steady-window IDs are unaccounted for by the traced calls; keep the measured 26–45 total separate from the roughly 25-ID unexplained portion.

## sharpens-framing: the old test still teaches the rejected window model

The PRD requires removing the “windows 0, 2 and 4 are genuinely steady” claim from the smoke comments and docs (`.pan/drafts/PAN-5836.md`, lines 209–212 and 282–293), yet WI-1 line 309 forbids editing existing tests. `tests/unit/scripts/bare-host-smoke-result.test.ts`, lines 53–58, still says exactly that in the comment above its burst replay. It would leave two contradictory explanations beside the same estimator. Permit a comment-only correction in that existing test while preserving its data and assertions.
