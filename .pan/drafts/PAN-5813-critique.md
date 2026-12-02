plan-digest: 3e43a972819ebf1ac601382554fd33a8657bb9142d3fe83ccf5e0692c2531386

## footnote: Close event order varies

The PRD says stdin `'close'` always follows child `'close'` on the EPIPE path ([.pan/drafts/PAN-5813.md](/home/eltmon/Projects/overdeck/workspaces/feature-pan-5813/.pan/drafts/PAN-5813.md), lines 48–52 and 82–84). I repeated its no-bundle case with the real shim and an 8 MiB payload: all 100 runs emitted stdin `EPIPE`, but 21 emitted stdin `'close'` before child `'close'`, while 79 emitted it after. The proposed two-close counter (lines 153–165) handles both orders, so the implementation is sound. Replace the fixed-order claim with “either close event may arrive first; wait for both.”
