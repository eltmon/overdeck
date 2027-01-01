# @overdeck/timelapse

An interactive, Gource-style timelapse of a git repository that runs in the browser. Directories grow as a force-laid-out tree and files appear, glow and disappear as the history plays. Directories glow softly, edges take the color of the files below them, the larger directories are labelled, and milestones appear as captions at the bottom. You can play, pause, scrub, zoom, pan and focus a directory. The package has three parts:

- a DOM-only browser core with a `mount()` API, drawn with WebGL2;
- a Node data builder that reads `git log` into the timelapse data format;
- the `overdeck-timelapse build` CLI, which writes a self-contained HTML page for any repository.

It is written from scratch for Overdeck and released under the [MIT license](LICENSE). The token spend report starts the explorer when it scrolls into view. With reduced motion enabled, press Play to start.

## Install

Run it with `npx @overdeck/timelapse build <repo> --out <dir>` (or `npm i -g @overdeck/timelapse`, then `overdeck-timelapse build ...`). The package publishes with each Overdeck release. Inside an Overdeck checkout you can still run it after `npm run build:timelapse` (the root `npm run build` runs it too):

```bash
node packages/timelapse/bin/overdeck-timelapse.mjs build <repo> --out <dir>
```

Node 22 or later is required.

## CLI

```bash
overdeck-timelapse build <repo> --out <dir> [options]
```

It writes `<dir>/timelapse.json` (packed timelapse data) and `<dir>/index.html`, a page with the player and the data inlined. The page works when opened from `file://` and makes no network request. It prints both paths and their sizes.

| Flag | Meaning |
| --- | --- |
| `--out <dir>` | Output directory (required). It is created when missing. |
| `--ref <ref>` | Revision to read history up to. Default `HEAD`. It is resolved to a full commit sha, and the same ref always writes the same bytes. |
| `--milestones <file>` | Milestones: a captions file with one `<epoch-seconds>\|<label>` per line (blank lines and `#` lines are skipped), or a `.json` file holding a `Milestone[]`. |
| `--exclude <glob>` | Drop paths that match. Repeatable. `**`, `*` and `?` are supported; a pattern without a leading `**/` is anchored at the repository root. |
| `--no-default-excludes` | Keep the paths the default excludes drop: `**/node_modules/**`, `**/dist/**`, `**/build/**`, `**/coverage/**`, `**/.tmp/**`, `**/*.min.js`, `**/*.map`. |
| `--author <from>=<to>` | Show git author `<from>` as `<to>`. Repeatable. |
| `--title <text>` | Page title. Default: the repository folder name. |
| `--help` | Print usage. |
| `--version` | Print the package version. |

Exit codes: 0 on success, 2 on a usage error, 1 on any other error (for example, a path that is not a git repository or a ref that does not exist).

History follows the first-parent chain (`git log --first-parent -m`), so replaying the events ends exactly at the ref's tree. A rename becomes a delete of the old path and an add of the new one. Authors are names only: the builder never reads email addresses. When a commit is dated earlier than the commit before it, its events play at that earlier commit's time, so the order and the final tree are kept. File names may contain any byte except NUL.

## mount()

```html
<div id="timelapse" style="height: 600px"></div>
<script src="timelapse.global.js"></script>
<script>
  fetch('timelapse.json')
    .then((response) => response.json())
    .then((data) => {
      const controller = OverdeckTimelapse.mount(document.getElementById('timelapse'), data, {
        autoplay: true,
        onSelectFile: (path) => console.log('clicked', path),
      });
    });
</script>
```

From a bundler, import it instead: `import { mount } from '@overdeck/timelapse';`. The Node builder is `@overdeck/timelapse/node` (`buildTimelapseData`, `serializeTimelapse`, `writeTimelapseFile`, `readGitEvents`, `parseCaptions`, `loadMilestones`, `renderStandalonePage`).

`readGitEvents` and `buildTimelapseData` take an optional `from`, an exclusive base revision. With it they read only the commits in `<from>..<ref>`, so a host can turn the commits made since the data was built into events for `appendEvents`. `refSha` and `refDate` still describe `ref`.

`mount(element, data, options)` accepts the object form or the packed form of the data (see [SCHEMA.md](SCHEMA.md)). It validates the data and throws `TimelapseDataError`, whose `errors` name each offending field, when the data is invalid. The player fills `element`, so give the element a height.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `theme` | the report's dark theme | Partial theme tokens; see "Theme" below. |
| `autoplay` | `true` | Start playing after mount. Forced to `false` under `prefers-reduced-motion: reduce`. |
| `speed` | `1` | Starting speed multiplier. |
| `speeds` | `[0.5, 1, 2, 4]` | The speed buttons. |
| `secondsPerDay` | `0.3` | Wall seconds per history day at 1x. Quiet stretches longer than 0.3 wall seconds are skipped. |
| `colorBy` | `'extension'` | Color files by `'extension'`, `'author'` or any attribute key. |
| `description` | generated | Screen-reader text, by default "Animated map of N files in M directories, first month to last month." |
| `messages` | | `{ noWebGL }`: the text shown when WebGL2 is not available. |
| `onSelectFile` | | `(path, { x, y, lastTouchedT, lastCommit?, lastAuthor? })` when a file is clicked. The player does nothing else. |
| `onSelectDirectory` | | `(path)` when a directory is clicked. The player then focuses it unless the callback returns `false`. |
| `onSeek` | | `(t)` after a user scrub, a milestone click or `controller.seek`. |
| `onTrackClick` | | `(point, track)` when a track point is clicked on the strip above the timeline. Each track point is also a button in a single Tab stop: arrow keys, Home and End move between points; Enter or Space calls `onTrackClick`. |
| `wheelZoom` | `'modifier'` | `'modifier'`: a plain wheel scrolls the page until the player is clicked or focused; Ctrl or ⌘ + wheel always zooms, and a hint says so. `'always'`: every wheel zooms (the standalone page uses this). |
| `debug` | `false` | Sets `window.__tl` to the controller and `window.__tlDebug` to test hooks (`directoryScreenPos`, `fileScreenPos`, `drawAndRead`, `frameCounts`, `labels`, `captions`). |

### Controller

| Method | Meaning |
| --- | --- |
| `play()` | Play. At the end of history it starts again from the first event. |
| `pause()` | Pause. |
| `seek(t)` | Jump to history time `t` (epoch seconds), clamped to the data. The picture at a given `t` is always the same. |
| `setSpeed(x)` | Set the speed multiplier. |
| `focus(path)` | Zoom to a directory's subtree; `focus(null)` returns to the whole tree. |
| `setColorBy(key)` | Recolor by `'extension'`, `'author'` or an attribute key. A legend appears for anything but `'extension'`. |
| `appendEvents(events, attributes?)` | Add events (live history) and, optionally, the attribute values of their commits. If the player stopped at the end by playing, it resumes into the new events. A seek that lands on the end stops playback, and later appends do not resume it. |
| `destroy()` | Stop and remove the player from the element. |
| `getStats()` | `{ frames, elapsedMs, p95FrameMs, playing, t, endT, startT, speed }`; `startT` is the first event's time and `speed` the current speed; frames and time count only while playing, since the last seek. `elapsedMs` and `p95FrameMs` are wall-clock frame intervals; a long frame counts at its real length even though history advances at most 250 ms per frame. |
| `getPlayback()` | `{ t, startT, endT, playing, speed }`: the playback position without frame statistics, cheap enough to read every frame. |
| `getLegend()` | `[{ label, color, count }]` for the current `colorBy`: the top 12 plus "Other". |
| `startCapture(options?)` | Starts recording the player. Returns `{ stream, canvas, width, height, stop() }`. `options.fps` (default 30) is the stream's frame rate; `options.maxWidth` (default 1920) caps the width, and the player is never scaled up. Width and height are even. Throws `Recording needs WebGL2` when WebGL2 is unavailable. |

#### Recording a clip

`startCapture()` draws a 2D compositor canvas on every frame and seek: the scene, the directory labels, the month and, unless coloring by extension, the legend. Captions, the rail and the controls are not drawn. Record its stream with `MediaRecorder`:

```js
const capture = controller.startCapture({ fps: 30 });
const recorder = new MediaRecorder(capture.stream, { mimeType: 'video/webm' });
const chunks = [];
recorder.ondataavailable = (event) => chunks.push(event.data);
recorder.onstop = () => {
  capture.stop();
  const clip = new Blob(chunks, { type: 'video/webm' });
};
recorder.start(1000);
controller.play();
// later: recorder.stop();
```

The compositor only updates while the player draws frames, so a hidden tab (no animation frames) records nothing new until it is visible again. `destroy()` stops any open capture.

### Overlays

The data can carry optional host overlays, which the dashboard view ([Codebase timelapse](https://overdeck.ai/features/timelapse), [#6669](https://github.com/eltmon/overdeck/issues/6669)) uses:

- `milestones` appear as ticks on the timeline and as captions during playback. Clicking a tick jumps to it.
- `tracks` draw on a thin strip above the timeline: `markers` as ticks, `heat` as cells whose strength is `value / max`.
- `attributes` map a commit hash to `{ key: value }`; `setColorBy(key)` colors each file by the value of the commit that last touched it.

## Theme

Each token comes from `options.theme`, then the host element's CSS custom property, then the default:

| Token | CSS property | Default |
| --- | --- | --- |
| `background` | `--tl-background` | `#0a0a0f` |
| `text` | `--tl-text` | `#e8e8f0` |
| `mutedText` | `--tl-muted-text` | `#8a8a9a` |
| `accent` | `--tl-accent` | `#6366f1` |
| `edge` | `--tl-edge` | `rgba(232,232,240,0.18)`: the edge color for directories with no files to take a color from |
| `directory` | `--tl-directory` | `#8a8a9a` |
| `fontFamily` | `--tl-font-family` | `'Inter', system-ui, sans-serif` |
| `monoFontFamily` | `--tl-mono-font-family` | `'JetBrains Mono', ui-monospace, monospace` |
| `extensionColors` | none | `{}`: extension (lowercase, no dot) to CSS color, replacing its hashed hue |

## Keyboard and pointer

While focus is inside the player:

| Key | Action |
| --- | --- |
| Space | Play or pause |
| `+` or `=` | Zoom in |
| `-` | Zoom out |
| Arrow keys | Pan (when the canvas has focus) |
| Home / End | Jump to the start / end |
| Escape | Reset the view |
| Arrow keys, Home / End | Move between track points (when a track point has focus) |

With a mouse or touch screen: drag to pan, pinch, or Ctrl/⌘ + wheel, to zoom; after you click the player, the wheel alone zooms. A plain wheel scrolls the page until the player is clicked. On a touch screen, a one-finger swipe scrolls the page until you tap the player. Double-click to zoom in, and click a directory to focus it. Every control is a labelled native button or input reachable by Tab, and the timeline slider announces the month.

## Browser support

The player needs WebGL2, which every current desktop and mobile browser has. Without it, the player shows the `messages.noWebGL` text and draws nothing. Play stays paused while WebGL2 is missing or its context is lost. The IIFE bundle is about 62 kB minified.

## Data format

[SCHEMA.md](SCHEMA.md) documents schema v1: the object form, the packed form the CLI writes, units, ordering and the validation rules.
