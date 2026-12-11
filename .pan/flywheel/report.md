# Flywheel report — 2026-12-11

## Shipped

- The wiki and viewer set (PAN-6387, 6389, 6390, 6400, 6388, 6403, 6405, 6404): merged, deployed and closed; order book archived.
- PAN-6382 (PRD tab rendered large PRDs as raw text) and PAN-6386 (background Bash output visible in the conversation).
- PAN-6425: the release npm job waits through npm's automated review, and its error text no longer calls that hold "staged".
- PAN-6426: `getConversationByTmuxSession` matched only the name with `conv-` stripped, so `self` failed inside the Flywheel (named `conv-flywheel`).
- Releases: v0.95.0, v0.96.0 and v0.96.1. All four packages (core, contracts, desktop, okf) are on npm at 0.96.1. The okf publish ran from CI over OIDC, which validated its new npm Trusted Publisher before the 2026-12-13 deadline.

## Substrate fixes this run

- PAN-6414: false DEAD health while an issue was still planning.
- PAN-6419: a contract gate for stale hook bundles, after three PRs went red on them.
- PAN-6425 and PAN-6426 (above).

## Open, not the Flywheel's

- PAN-6429 (filed by conv-20261210-b037): npm review holds run one after another, so desktop's ~55-minute hold still outlasted the 45-minute wait and v0.96.1 needed one manual re-run. Proposal: publish all four packages first, then wait for all. Not released for pickup.
- PRs #6402, #6399 and #6262 belong to the operator.

## In flight

Nothing.
