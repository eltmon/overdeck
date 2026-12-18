# PAN-6668 UAT evidence: interactive codebase timelapse

## Frame rate (D22, NFR-1)

`node scripts/token-report/measure-timelapse-fps.mjs` played the report's full history (data at `749b17972ab23caee14828e594858bdf8b7fbcdb`) at 1x in headless Chromium 153.0.8010.12 with default flags (vsync on), 1280×720 at deviceScaleFactor 1:

- **60.0 fps average** (4,947 frames over 82.4 s of playback); the bar is 55 fps.
- p95 frame time 16.7 ms.
- Raw numbers: [fps.json](fps.json).

None of the WI-16 fallbacks were needed.

## Screenshots (FR-16)

`node scripts/token-report/shoot-timelapse.mjs` captured the report's live view at 25%, 60% and 100% of history:

| | 25% | 60% | 100% |
|---|---|---|---|
| 1280×720 | [timelapse-1280-25.png](timelapse-1280-25.png) | [timelapse-1280-60.png](timelapse-1280-60.png) | [timelapse-1280-100.png](timelapse-1280-100.png) |
| 390×844 | [timelapse-390-25.png](timelapse-390-25.png) | [timelapse-390-60.png](timelapse-390-60.png) | [timelapse-390-100.png](timelapse-390-100.png) |

[layout-full-history.png](layout-full-history.png) is the WI-8 layout review image: the player alone, at 100% of origin/main history.
