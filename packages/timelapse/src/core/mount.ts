/**
 * mount(): wires the timeline, layout, camera, scene and WebGL2 renderer into
 * a requestAnimationFrame loop and returns the controller.
 *
 * - Only this module reads the clock (the rAF timestamp); the model takes
 *   time as an argument (D4).
 * - seek(t) is a cold rebuild: replay, cold layout settle, camera snap, one
 *   synchronous draw (D3, D25).
 * - Playback pauses at the end of history; appendEvents past the end resumes
 *   it when the player ended by playing (D24).
 * - The loop idles when nothing moves; requestFrame() wakes it.
 */

import { Camera } from './camera.js';
import { startPlayerCapture } from './capture.js';
import { attachCaptionStack } from './caption-stack.js';
import { legendFor, type LegendEntry } from './colors.js';
import type { MountOptions, PlayerContext, PlayerEvent, PlayerState, PlayerStats, TimelapseCapture, TimelapseController } from './context.js';
import { attachControls } from './controls.js';
import { buildPlayerDom } from './dom.js';
import { attachGestures } from './gestures.js';
import { attachLabels } from './labels.js';
import { Layout } from './layout.js';
import { monthIndex, monthLabel } from './months.js';
import { attachOverlays } from './overlays.js';
import { isPacked, packedEnvelopeErrors, unpack, type PackedTimelapseData } from './packed.js';
import { advance } from './playback.js';
import { attachRail } from './rail.js';
import { createRenderer } from './renderer.js';
import { Scene } from './scene.js';
import { TimelapseDataError, validateTimelapseData, type Attributes, type TimelapseData, type TimelapseEvent } from './schema.js';
import { DEFAULT_THEME, parseColorOr, resolveTheme } from './theme.js';
import { Timeline } from './timeline.js';

export type {
  CaptureOptions,
  MountOptions,
  PlaybackState,
  PlayerContext,
  PlayerEvent,
  PlayerState,
  PlayerStats,
  SelectFileInfo,
  TimelapseCapture,
  TimelapseController,
} from './context.js';

export const DEFAULT_SPEEDS = [0.5, 1, 2, 4];
export const DEFAULT_NO_WEBGL = 'This view needs WebGL2. Watch the video above instead.';
const MAX_FRAME_MS = 250;

/** Unpacks the packed form, then validates; throws TimelapseDataError on invalid data. */
export function normalizeData(input: TimelapseData | PackedTimelapseData): TimelapseData {
  let data: unknown = input;
  if (isPacked(input)) {
    const envelope = packedEnvelopeErrors(input);
    if (envelope.length > 0) throw new TimelapseDataError(envelope);
    try {
      data = unpack(input);
    } catch (error) {
      throw new TimelapseDataError([{ path: 'commits', message: error instanceof Error ? error.message : String(error) }]);
    }
  }
  const result = validateTimelapseData(data);
  if (!result.ok) throw new TimelapseDataError(result.errors);
  return result.data;
}

function fnv1aHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** "Animated map of N files in M directories, <first month> to <last month>.", counting what exists at the end of history. */
function defaultDescription(timeline: Timeline): string {
  const end = new Timeline(timeline.events);
  end.seek(end.endT);
  const dirs = new Set<string>();
  for (const path of end.alive.keys()) {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) dirs.add(path.slice(0, slash));
  }
  return `Animated map of ${end.alive.size} files in ${dirs.size} directories, ${monthLabel(timeline.firstT)} to ${monthLabel(timeline.endT)}.`;
}

export function mount(element: HTMLElement, input: TimelapseData | PackedTimelapseData, options: MountOptions = {}): TimelapseController {
  const data = normalizeData(input);
  const view = element.ownerDocument.defaultView;
  const computed = view?.getComputedStyle(element);
  const theme = resolveTheme(options.theme, (name) => computed?.getPropertyValue(name) ?? '');
  const reducedMotion = view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const dom = buildPlayerDom(element, theme);
  const timeline = new Timeline(data.events);
  const layout = new Layout();
  const camera = new Camera();
  // appendEvents merges attribute values into this object, which the scene and
  // the legend read, so it must exist before the scene captures it.
  data.attributes ??= {};
  const scene = new Scene(timeline, layout, theme, data.attributes);
  const secondsPerDay = options.secondsPerDay ?? 0.3;
  const background = parseColorOr(theme.background, DEFAULT_THEME.background);
  const state: PlayerState = {
    t: timeline.firstT,
    playing: false,
    speed: options.speed ?? 1,
    colorBy: options.colorBy ?? 'extension',
    focusPath: null,
    reducedMotion,
  };
  let endedByPlay = false;
  let destroyed = false;
  let rafId = 0;
  let lastNow = 0;
  /** D37: the rAF timestamp of the current or last frame, for ctx.now(). */
  let currentNow = 0;
  /** D38: batch sizes of the last draw(), for the frameCounts() debug hook. */
  let lastCounts = { bloom: 0, glow: 0, edgeVertices: 0, files: 0, dirs: 0 };
  let layoutAwake = false;
  let shownMonth = Number.NaN;
  let frameTimes: number[] = [];
  let playElapsed = 0;
  /** D34: playback clock, wall ms × speed, advancing only while playing. Glow age is measured on it. */
  let playClockMs = 0;
  const listeners = new Map<PlayerEvent, Set<() => void>>();
  /** PAN-6708: captures still recording; destroy() stops them. */
  const captures = new Set<TimelapseCapture>();
  const emit = (event: PlayerEvent): void => {
    for (const listener of listeners.get(event) ?? []) listener();
  };

  dom.description.textContent = options.description ?? defaultDescription(timeline);
  const renderer = createRenderer(dom.canvas);
  const showMessage = (text: string | null): void => {
    dom.message.hidden = text === null;
    dom.message.textContent = text ?? '';
  };
  if (!renderer) showMessage(options.messages?.noWebGL ?? DEFAULT_NO_WEBGL);

  const dpr = (): number => Math.min(view?.devicePixelRatio ?? 1, 2);
  const measure = (): void => {
    const rect = dom.stage.getBoundingClientRect();
    camera.setViewport(rect.width, rect.height);
    renderer?.resize(rect.width, rect.height, dpr());
  };

  const targetBounds = () => {
    if (state.focusPath !== null && layout.directoryIndexOf(state.focusPath) !== -1) return layout.bounds(state.focusPath);
    return layout.bounds();
  };

  const syncAttributes = (): void => {
    const mode = camera.mode;
    const scale = camera.scale.toFixed(3);
    if (dom.root.dataset.cameraMode !== mode) dom.root.dataset.cameraMode = mode;
    if (dom.root.dataset.cameraScale !== scale) dom.root.dataset.cameraScale = scale;
  };

  const draw = (): void => {
    if (!renderer || renderer.lost) return;
    scene.refreshTints(state.colorBy);
    const files = scene.files();
    const frame = {
      camera,
      dpr: dpr(),
      background,
      bloom: scene.bloom({ scale: camera.scale, dpr: dpr() }),
      edges: scene.edges(1 / camera.scale),
      dirs: scene.dirs(),
      files,
      glow: scene.glow(playClockMs, !reducedMotion),
    };
    renderer.draw(frame);
    lastCounts = { bloom: frame.bloom.count, glow: frame.glow.count, edgeVertices: frame.edges.count, files: files.count, dirs: frame.dirs.count };
  };

  const updateMonth = (fade: boolean): void => {
    const index = monthIndex(state.t);
    if (index === shownMonth) return;
    shownMonth = index;
    dom.month.textContent = monthLabel(state.t);
    dom.month.classList.remove('tl-fade');
    if (fade && !reducedMotion) {
      void dom.month.offsetWidth; // restart the CSS animation
      dom.month.classList.add('tl-fade');
    }
  };

  /** Drops a focus whose directory no longer exists; the camera leaves focus mode. */
  const reconcileFocus = (): void => {
    if (state.focusPath !== null && layout.directoryIndexOf(state.focusPath) === -1) {
      state.focusPath = null;
      if (camera.mode === 'focus') camera.mode = 'auto';
    }
  };

  /** Applies history up to `t` incrementally (forward playback). */
  const stepTo = (t: number): void => {
    const changes = timeline.applyUntil(t);
    state.t = t;
    for (const path of changes.removed) {
      scene.removeFile(path);
      layout.removeFile(path);
    }
    for (const path of changes.added) {
      layout.addFile(path);
      scene.recolor(path, state.colorBy);
      scene.touch(path, playClockMs);
    }
    for (const path of changes.touched) {
      scene.recolor(path, state.colorBy);
      scene.touch(path, playClockMs);
    }
    if (changes.added.length + changes.removed.length + changes.touched.length > 0) layoutAwake = true;
    reconcileFocus();
    updateMonth(true);
  };

  const resetStats = (): void => {
    frameTimes = [];
    playElapsed = 0;
  };

  /** Cold rebuild at `t` (D3), camera snap and one synchronous draw (D25). */
  const seekInternal = (target: number): void => {
    const t = Math.min(Math.max(target, timeline.firstT), timeline.endT);
    timeline.seek(t);
    state.t = t;
    layout.rebuild(timeline.alive.keys());
    layoutAwake = layout.maxSpeed > 0;
    scene.recolorAll(state.colorBy);
    scene.resetRecent(t, secondsPerDay, playClockMs);
    reconcileFocus();
    if (camera.mode !== 'user') camera.snap(targetBounds());
    updateMonth(false);
    resetStats();
    syncAttributes();
    draw();
    emit('seek');
    if (layoutAwake) requestFrame();
  };

  const frame = (now: number): void => {
    rafId = 0;
    if (destroyed) return;
    currentNow = now;
    /** Wall time since the last frame; the first frame after idle counts as one 60 Hz frame. */
    const wallMs = lastNow === 0 ? 1000 / 60 : now - lastNow;
    /** History advances by at most MAX_FRAME_MS per frame; the stats keep the real interval. */
    const dt = Math.min(wallMs, MAX_FRAME_MS);
    lastNow = now;
    if (state.playing) {
      playClockMs += dt * state.speed;
      const next = advance(state, dt, timeline.nextEventT, { secondsPerDay, endT: timeline.endT });
      stepTo(next);
      frameTimes.push(wallMs);
      playElapsed += wallMs;
      if (state.t >= timeline.endT) {
        state.playing = false;
        endedByPlay = true;
        emit('state');
      }
    }
    if (layoutAwake) {
      layout.tick();
      layoutAwake = layout.maxSpeed > 0;
    }
    const cameraMoved = camera.update(dt, targetBounds());
    draw();
    syncAttributes();
    emit('frame');
    if (state.playing || layoutAwake || cameraMoved) requestFrame();
    else lastNow = 0;
  };

  function requestFrame(): void {
    if (!renderer || destroyed || rafId !== 0 || !view) return;
    rafId = view.requestAnimationFrame(frame);
  }

  const controller: TimelapseController = {
    play() {
      // No renderer (no WebGL2) or a lost context: nothing can draw, so stay paused.
      if (destroyed || !renderer || renderer.lost) return;
      if (state.t >= timeline.endT) seekInternal(timeline.firstT);
      state.playing = true;
      endedByPlay = false;
      emit('state');
      requestFrame();
    },
    pause() {
      if (destroyed) return;
      state.playing = false;
      endedByPlay = false;
      emit('state');
    },
    seek(t) {
      if (destroyed) return;
      endedByPlay = false;
      seekInternal(t);
      // D24: only playback that runs into endT counts as ending by play. A seek that lands
      // there stops playback now, so the next frame does not record a natural stop.
      if (state.playing && state.t >= timeline.endT) {
        state.playing = false;
        emit('state');
      }
      options.onSeek?.(state.t);
    },
    setSpeed(x) {
      if (destroyed || !(x > 0)) return;
      state.speed = x;
      emit('state');
    },
    focus(path) {
      if (destroyed) return;
      if (path === null) {
        state.focusPath = null;
        camera.mode = 'auto';
      } else if (layout.directoryIndexOf(path) !== -1) {
        state.focusPath = path;
        camera.mode = 'focus';
      } else {
        return;
      }
      syncAttributes();
      emit('state');
      requestFrame();
    },
    setColorBy(key) {
      if (destroyed) return;
      state.colorBy = key;
      scene.recolorAll(key);
      draw();
      emit('state');
      requestFrame();
    },
    appendEvents(events: TimelapseEvent[], attributes?: Attributes) {
      if (destroyed || events.length === 0) return;
      const sorted = [...events].sort((a, b) => a.t - b.t);
      const check = validateTimelapseData({ schemaVersion: 1, events: sorted, attributes });
      if (!check.ok) throw new TimelapseDataError(check.errors);
      if (attributes !== undefined) Object.assign(data.attributes ??= {}, attributes);
      const oldEnd = timeline.endT;
      const { rebuilt } = timeline.append(sorted);
      if (rebuilt) {
        layout.rebuild(timeline.alive.keys());
        layoutAwake = layout.maxSpeed > 0;
        scene.recolorAll(state.colorBy);
        scene.resetRecent(state.t, secondsPerDay, playClockMs);
        reconcileFocus();
        syncAttributes();
      }
      if (timeline.endT > oldEnd && endedByPlay) {
        state.playing = true;
        endedByPlay = false;
        emit('state');
      }
      emit('data');
      draw();
      requestFrame();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId !== 0) view?.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      for (const detach of detachers) detach();
      for (const capture of [...captures]) capture.stop();
      listeners.clear();
      renderer?.destroy();
      dom.root.remove();
      if (options.debug && view) {
        const globals = view as unknown as Record<string, unknown>;
        if (globals.__tl === controller) {
          delete globals.__tl;
          delete globals.__tlDebug;
        }
      }
    },
    getStats(): PlayerStats {
      const sorted = [...frameTimes].sort((a, b) => a - b);
      const p95 = sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      return {
        frames: frameTimes.length,
        elapsedMs: playElapsed,
        p95FrameMs: p95,
        playing: state.playing,
        t: state.t,
        endT: timeline.endT,
        startT: timeline.firstT,
        speed: state.speed,
      };
    },
    getPlayback() {
      return { t: state.t, startT: timeline.firstT, endT: timeline.endT, playing: state.playing, speed: state.speed };
    },
    getLegend(): LegendEntry[] {
      const files = [...timeline.alive].map(([path, s]) => ({ path, lastAuthor: s.lastAuthor, lastCommit: s.lastCommit }));
      return legendFor(files, state.colorBy, data.attributes, theme);
    },
    startCapture(captureOptions) {
      if (destroyed || !renderer || renderer.lost) throw new Error('Recording needs WebGL2');
      // attachLabels inserts its canvas right after the GL canvas.
      const labelsCanvas = dom.stage.querySelector<HTMLCanvasElement>('canvas.tl-labels');
      const capture = startPlayerCapture(ctx, labelsCanvas, captureOptions);
      const stop = capture.stop;
      const tracked: TimelapseCapture = {
        ...capture,
        stop() {
          captures.delete(tracked);
          stop();
        },
      };
      captures.add(tracked);
      return tracked;
    },
  };

  const ctx: PlayerContext = {
    controller,
    timeline,
    layout,
    camera,
    canvas: dom.canvas,
    dom,
    options,
    theme,
    data,
    speeds: options.speeds ?? DEFAULT_SPEEDS,
    state,
    requestFrame,
    now: () => currentNow,
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(listener);
      return () => set.delete(listener);
    },
  };

  renderer?.onContextChange((lost) => {
    if (lost) {
      state.playing = false;
      endedByPlay = false;
      showMessage(options.messages?.noWebGL ?? DEFAULT_NO_WEBGL);
      emit('state');
    } else {
      showMessage(null);
      measure();
      draw();
    }
  });

  measure();
  const ResizeObserverCtor = view?.ResizeObserver;
  const resizeObserver = ResizeObserverCtor
    ? new ResizeObserverCtor(() => {
        if (destroyed) return;
        measure();
        if (camera.mode !== 'user') camera.snap(targetBounds());
        syncAttributes();
        draw();
        emit('resize');
      })
    : undefined;
  resizeObserver?.observe(dom.stage);

  const labels = attachLabels(ctx);
  const captions = attachCaptionStack(ctx);
  const detachers = [attachControls(ctx), attachGestures(ctx), attachRail(ctx), attachOverlays(ctx), labels, captions];

  if (options.debug && view) {
    const globals = view as unknown as Record<string, unknown>;
    const screenPos = (wx: number, wy: number) => camera.worldToScreen(wx, wy);
    globals.__tl = controller;
    globals.__tlDebug = {
      directoryScreenPos(path: string) {
        const slot = layout.directoryIndexOf(path);
        if (slot === -1) return null;
        const positions = layout.directoryPositions();
        return screenPos(positions[slot * 2], positions[slot * 2 + 1]);
      },
      fileScreenPos(path: string) {
        const slot = layout.fileIndexOf(path);
        if (slot === -1) return null;
        const positions = layout.filePositions();
        return screenPos(positions[slot * 2], positions[slot * 2 + 1]);
      },
      frameCounts: () => ({ ...lastCounts }),
      labels: () => labels.drawn(),
      captions: () => captions.visible(),
      drawAndRead() {
        if (!renderer) return { nonBackgroundPixels: 0, hash: '' };
        draw();
        const pixels = renderer.readPixels();
        const bg = background.map((v) => Math.round(v * 255));
        let nonBackground = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] !== bg[0] || pixels[i + 1] !== bg[1] || pixels[i + 2] !== bg[2]) nonBackground += 1;
        }
        return { nonBackgroundPixels: nonBackground, hash: fnv1aHex(pixels) };
      },
    };
  }

  seekInternal(timeline.firstT);
  if ((options.autoplay ?? true) && !reducedMotion) controller.play();
  return controller;
}
