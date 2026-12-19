/**
 * Public mount types, and the PlayerContext that mount() hands to the
 * controls, gestures, rail and overlays modules. Types only.
 */

import type { Camera } from './camera.js';
import type { LegendEntry } from './colors.js';
import type { PlayerDom } from './dom.js';
import type { Layout } from './layout.js';
import type { Attributes, TimelapseData, TimelapseEvent, Track, TrackPoint } from './schema.js';
import type { ThemeTokens } from './theme.js';
import type { Timeline } from './timeline.js';

export interface SelectFileInfo {
  /** CSS pixels relative to the canvas. */
  x: number;
  y: number;
  lastTouchedT: number;
  lastCommit?: string;
  lastAuthor?: string;
}

export interface MountOptions {
  theme?: Partial<ThemeTokens>;
  /** Default true; forced false under prefers-reduced-motion. */
  autoplay?: boolean;
  /** Default 1. */
  speed?: number;
  /** Default [0.5, 1, 2, 4]. */
  speeds?: number[];
  /** Wall seconds per history day at 1x; default 0.3. */
  secondsPerDay?: number;
  /** Default 'extension'. */
  colorBy?: string;
  /** Screen-reader text; default generated from the data. */
  description?: string;
  messages?: { noWebGL?: string };
  onSelectFile?(path: string, info: SelectFileInfo): void;
  /** Return false to suppress the built-in focus. */
  onSelectDirectory?(path: string): boolean | void;
  /** Fired on user scrub, milestone click and controller.seek. */
  onSeek?(t: number): void;
  onTrackClick?(point: TrackPoint, track: Track): void;
  /** Exposes window.__tl (the controller) and window.__tlDebug test hooks. */
  debug?: boolean;
  /** 'modifier' (default): a plain wheel zooms only once the player is engaged (clicked or focused); Ctrl/Cmd + wheel always zooms. 'always': every wheel zooms. */
  wheelZoom?: 'modifier' | 'always';
}

export interface PlayerStats {
  /** Frames drawn while playing since the last seek. */
  frames: number;
  /** Wall milliseconds spent playing since the last seek. */
  elapsedMs: number;
  /** 95th-percentile frame time while playing, milliseconds. */
  p95FrameMs: number;
  playing: boolean;
  t: number;
  endT: number;
  /** The first event's time (0 with no events). PAN-6708. */
  startT: number;
  /** The current playback speed. PAN-6708. */
  speed: number;
}

/** The playback position only, without frame statistics: cheap enough to read every frame (PAN-6708). */
export interface PlaybackState {
  t: number;
  startT: number;
  endT: number;
  playing: boolean;
  speed: number;
}

/** startCapture options (PAN-6708). */
export interface CaptureOptions {
  /** Frame rate of the capture stream; default 30. */
  fps?: number;
  /** Widest compositor in pixels; default 1920. The GL canvas is never scaled up. */
  maxWidth?: number;
}

/** A running capture: the compositor canvas and its stream. stop() ends every track; a second stop() does nothing. */
export interface TimelapseCapture {
  stream: MediaStream;
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  stop(): void;
}

export interface TimelapseController {
  play(): void;
  pause(): void;
  seek(t: number): void;
  setSpeed(x: number): void;
  focus(path: string | null): void;
  setColorBy(key: string): void;
  /** Adds events and, optionally, the attribute values of their commits (merged before the events apply). */
  appendEvents(events: TimelapseEvent[], attributes?: Attributes): void;
  destroy(): void;
  getStats(): PlayerStats;
  /** The playback position without frame statistics; cheap to read every frame (PAN-6708). */
  getPlayback(): PlaybackState;
  getLegend(): LegendEntry[];
  /** Records the player: a 2D compositor redrawn on every frame and seek (PAN-6708). Throws without WebGL2. */
  startCapture(options?: CaptureOptions): TimelapseCapture;
}

export interface PlayerState {
  t: number;
  playing: boolean;
  speed: number;
  colorBy: string;
  focusPath: string | null;
  reducedMotion: boolean;
}

/**
 * Events the player emits to its modules:
 * - 'frame' after each drawn frame;
 * - 'seek' after a seek (user or internal);
 * - 'data' after appendEvents (endT may have grown);
 * - 'state' after play, pause, speed, focus or colorBy changes;
 * - 'resize' after the stage size changes.
 */
export type PlayerEvent = 'frame' | 'seek' | 'data' | 'state' | 'resize';

export interface PlayerContext {
  controller: TimelapseController;
  timeline: Timeline;
  layout: Layout;
  camera: Camera;
  canvas: HTMLCanvasElement;
  dom: PlayerDom;
  options: MountOptions;
  theme: ThemeTokens;
  data: TimelapseData;
  speeds: number[];
  state: Readonly<PlayerState>;
  /** Schedules one animation frame (a no-op without WebGL2 or after destroy). */
  requestFrame(): void;
  /** The rAF timestamp of the frame being emitted, or of the last frame (0 before the first). Modules read time here, never the clock (D4). */
  now(): number;
  on(event: PlayerEvent, listener: () => void): () => void;
}
