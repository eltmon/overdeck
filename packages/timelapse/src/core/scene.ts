/**
 * Turns the timeline and layout into renderer batches: per-file colors
 * (recomputed only for changed files), the glow of recently touched files
 * (D16), and the interleaved vertex arrays. Buffers are reused.
 */

import { colorForFile } from './colors.js';
import type { Layout } from './layout.js';
import { grow } from './layout-physics.js';
import { LINE_STRIDE, POINT_STRIDE, type LineBatch, type PointBatch } from './renderer.js';
import type { Attributes } from './schema.js';
import { DEFAULT_THEME, parseColorOr, type ThemeTokens } from './theme.js';
import type { Timeline } from './timeline.js';

/** D16: a file glows for 3 history days after a change. */
export const GLOW_SECONDS = 3 * 86_400;
const FILE_SIZE = 0.9;
const DIR_SIZE = 1.4;

/** Grows a per-frame scratch buffer. The old contents are dropped: callers rewrite it every frame. */
function growTo(array: Float32Array, size: number): Float32Array {
  return array.length >= size ? array : new Float32Array(Math.max(size, array.length * 2));
}

export class Scene {
  private colors: Float32Array = new Float32Array(0);
  private readonly recent = new Map<string, number>();
  private fileData: Float32Array = new Float32Array(0);
  private dirData: Float32Array = new Float32Array(0);
  private glowData: Float32Array = new Float32Array(0);
  private edgeData: Float32Array = new Float32Array(0);
  /** File positions from the last files() call; glow() reuses them in the same frame. */
  private positions: Float32Array = new Float32Array(0);
  private readonly dirColor;
  private readonly edgeColor;

  constructor(
    private readonly timeline: Timeline,
    private readonly layout: Layout,
    private readonly theme: ThemeTokens,
    private readonly attributes: Attributes | undefined,
  ) {
    this.dirColor = parseColorOr(theme.directory, DEFAULT_THEME.directory);
    this.edgeColor = parseColorOr(theme.edge, DEFAULT_THEME.edge);
  }

  /** Recolors one file from its timeline state. */
  recolor(path: string, colorBy: string): void {
    const slot = this.layout.fileIndexOf(path);
    const state = this.timeline.alive.get(path);
    if (slot === -1 || !state) return;
    // `colors` is persistent per-slot state, so growing it must keep the colors already stored.
    this.colors = grow(this.colors, this.layout.fileCapacity * 3);
    const [r, g, b] = colorForFile({ path, lastAuthor: state.lastAuthor, lastCommit: state.lastCommit }, colorBy, this.attributes, this.theme);
    this.colors[slot * 3] = r;
    this.colors[slot * 3 + 1] = g;
    this.colors[slot * 3 + 2] = b;
  }

  /** The stored RGB of a file slot (0..1 each). */
  fileColor(slot: number): [number, number, number] {
    return [this.colors[slot * 3] ?? 0, this.colors[slot * 3 + 1] ?? 0, this.colors[slot * 3 + 2] ?? 0];
  }

  recolorAll(colorBy: string): void {
    for (const path of this.timeline.alive.keys()) this.recolor(path, colorBy);
  }

  /** Marks a file as just changed, so it glows. */
  touch(path: string, t: number): void {
    this.recent.delete(path);
    this.recent.set(path, t);
  }

  /** Rebuilds the glow set from the alive files (after a seek or rebuild). */
  resetRecent(t: number): void {
    this.recent.clear();
    const touched: Array<[string, number]> = [];
    for (const [path, state] of this.timeline.alive) if (t - state.lastTouchedT < GLOW_SECONDS) touched.push([path, state.lastTouchedT]);
    touched.sort((a, b) => a[1] - b[1]);
    for (const [path, at] of touched) this.recent.set(path, at);
  }

  files(): PointBatch {
    const layout = this.layout;
    const positions = (this.positions = layout.filePositions());
    this.fileData = growTo(this.fileData, layout.fileCount * POINT_STRIDE);
    const out = this.fileData;
    let n = 0;
    for (let slot = 0; slot < layout.fileCapacity; slot++) {
      if (!layout.isFileAlive(slot)) continue;
      const o = n * POINT_STRIDE;
      out[o] = positions[slot * 2];
      out[o + 1] = positions[slot * 2 + 1];
      out[o + 2] = FILE_SIZE;
      out[o + 3] = this.colors[slot * 3];
      out[o + 4] = this.colors[slot * 3 + 1];
      out[o + 5] = this.colors[slot * 3 + 2];
      out[o + 6] = 1;
      n += 1;
    }
    return { data: out, count: n, minPx: 1.6, maxPx: 9 };
  }

  dirs(): PointBatch {
    const layout = this.layout;
    const positions = layout.directoryPositions();
    this.dirData = growTo(this.dirData, layout.directoryCount * POINT_STRIDE);
    const out = this.dirData;
    const [r, g, b, a] = this.dirColor;
    let n = 0;
    for (let slot = 0; slot < layout.directoryCapacity; slot++) {
      if (!layout.isDirectoryAlive(slot)) continue;
      const o = n * POINT_STRIDE;
      out[o] = positions[slot * 2];
      out[o + 1] = positions[slot * 2 + 1];
      out[o + 2] = DIR_SIZE;
      out[o + 3] = r;
      out[o + 4] = g;
      out[o + 5] = b;
      out[o + 6] = a * 0.85;
      n += 1;
    }
    return { data: out, count: n, minPx: 2, maxPx: 12 };
  }

  edges(): LineBatch {
    const positions = this.layout.directoryPositions();
    const pairs = this.layout.edges();
    this.edgeData = growTo(this.edgeData, pairs.length * LINE_STRIDE);
    const out = this.edgeData;
    const [r, g, b, a] = this.edgeColor;
    for (let i = 0; i < pairs.length; i++) {
      const o = i * LINE_STRIDE;
      out[o] = positions[pairs[i] * 2];
      out[o + 1] = positions[pairs[i] * 2 + 1];
      out[o + 2] = r;
      out[o + 3] = g;
      out[o + 4] = b;
      out[o + 5] = a;
    }
    return { data: out, count: pairs.length };
  }

  /** Additive glow for files touched in the last GLOW_SECONDS of history; drops expired entries. Call after files(). */
  glow(t: number, enabled: boolean): PointBatch {
    const batch: PointBatch = { data: this.glowData, count: 0, minPx: 5, maxPx: 27, additive: true };
    if (!enabled) return batch;
    const positions = this.positions;
    this.glowData = growTo(this.glowData, this.recent.size * POINT_STRIDE);
    batch.data = this.glowData;
    for (const [path, at] of this.recent) {
      const alpha = 1 - (t - at) / GLOW_SECONDS;
      const slot = this.layout.fileIndexOf(path);
      if (alpha <= 0 || slot === -1) {
        this.recent.delete(path);
        continue;
      }
      if (alpha > 1) continue; // touched after t (a seek went back); not yet visible
      const o = batch.count * POINT_STRIDE;
      batch.data[o] = positions[slot * 2];
      batch.data[o + 1] = positions[slot * 2 + 1];
      batch.data[o + 2] = FILE_SIZE * 3;
      batch.data[o + 3] = this.colors[slot * 3];
      batch.data[o + 4] = this.colors[slot * 3 + 1];
      batch.data[o + 5] = this.colors[slot * 3 + 2];
      batch.data[o + 6] = alpha * 0.9;
      batch.count += 1;
    }
    return batch;
  }
}
