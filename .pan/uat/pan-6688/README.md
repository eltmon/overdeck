# PAN-6688 UAT evidence: timelapse player polish

## Deviation from the plan: bloom constants

The WI-11 tuning checkpoint allowed `BLOOM_ALPHA` up to 0.24 and `BLOOM_SPREAD` up to 2.6. At that ceiling the 10% point reached only 0.430 × the video's ink (the bar is 0.5). The video's ink at the calibrated matching dates is higher than plan fact 9 assumed (0.342 / 0.271 / 0.259 against 0.301 / 0.260 / 0.191).

Alpha and spread barely moved the ink because most bloom sprites sat on the 16 px floor (at 95% of history the camera scale is 0.37 and most of the 1,207 sprites were 16 px), far under the 1.5M px² fill budget. The question went to the operator through `pan ask` (od-4ed65eb8); the Flywheel approved raising the floor.

| Setting | 10% | 50% | 95% | fps |
| --- | --- | --- | --- | --- |
| Plan default (alpha 0.16, spread 2.2, floor 16 px) | 0.35 | 0.46 | 0.56 | 60.0 |
| Plan ceiling (alpha 0.24, spread 2.6, floor 16 px) | 0.43 | 0.51 | 0.60 | not measured |
| **Final (alpha 0.24, spread 2.6, floor 32 px)** | **0.54** | **0.74** | **0.87** | **59.9** |

Values are live ink ÷ video ink.

**Final constants** (`packages/timelapse/src/core/scene.ts`): `BLOOM_ALPHA = 0.24`, `BLOOM_SPREAD = 2.6`, `BLOOM_MIN_PX = 32`, `BLOOM_MAX_PX = 128`, `BLOOM_FILL_BUDGET = 1_500_000`; glow `GLOW_MS = 2500`, `MAX_GLOW = 2000`, sprites 8–24 px.

## Frame rate (D42, NFR-1)

`node scripts/token-report/measure-timelapse-fps.mjs --out .pan/uat/pan-6688/fps.json` played the report's full history (data at `42479cefd328236ab44e8567a322e43595dd4fdf`) at 1x on the rebuilt `player.js` in headless Chromium 153.0.8010.12 with default flags (vsync on), 1280×720 at deviceScaleFactor 1:

- **59.9 fps average** (4,938 frames over 82.5 s of playback); the bar is 55 fps.
- p95 frame time 16.8 ms.
- Raw numbers: [fps.json](fps.json).

## Video and live side by side (AC2)

`node scripts/token-report/compare-timelapse.mjs` calibrated the video's clock from its own month label: 11 label changes for the 11 UTC month starts between the first and last event (D41). Ink is the share of pixels whose summed |ΔRGB| from `#0e1628` exceeds 24; the video frame is cropped to its top 730 rows.

| Point | Month (both halves) | Video s | Video ink | Live ink | Ratio | Labels | Bloom sprites | Tree box (x / y of stage) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10% | February 2026 | 8.62 | 0.342 | 0.186 | 0.54 | 12 | 185 | 0.707 / 0.885 |
| 50% | July 2026 | 44.77 | 0.271 | 0.201 | 0.74 | 15 | 620 | 0.587 / 0.912 |
| 95% | December 2026 | 86.23 | 0.259 | 0.225 | 0.87 | 14 | 1,207 | 0.619 / 0.915 |

Composites (video left, live right): [compare-10.png](compare-10.png), [compare-50.png](compare-50.png), [compare-95.png](compare-95.png). [compare-caption.png](compare-caption.png) was taken while playing at 1x across the "Merge train" milestone (June 2026, video 38.01 s): the live half shows the caption at the bottom center. Raw numbers: [compare.json](compare.json).

## D30 touch checkpoint

The existing two-finger pinch test (`tests/e2e/timelapse-gestures.spec.ts`, "zooms with a two-finger touch pinch") passes on an unengaged player with the canvas at `touch-action: pan-y`. The fallback (`touch-action: none` in both modes) was not needed.
