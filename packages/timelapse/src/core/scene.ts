/**
 * Turns the timeline and layout into renderer batches: per-file colors
 * (recomputed only for changed files), the glow of recently touched files
 * (PAN-6688 D34), and the interleaved vertex arrays. Buffers are reused.
 *
 * Glow age is measured on the playback clock (wall ms × speed, advancing
 * only while playing), so the glow freezes while paused. A seek seeds it from
 * each file's history age, so the picture at a given t does not depend on
 * the clock.
 *
 * Directory tints (PAN-6688 D31): each directory slot keeps counts of its own
 * alive files' color keys, updated incrementally by recolor() and
 * removeFile(). refreshTints() recomputes the own tint of each changed
 * directory (the most common key) and then gives a directory with no own
 * tint the tint of its child with the largest subtree. Edges are gradient
 * quads from the parent's tint to the child's (D32).
 */

import { colorForKey, colorKeyFor, type Rgb } from './colors.js';
import type { Layout } from './layout.js';
import { NODE_RADIUS, grow } from './layout-physics.js';
import { LINE_STRIDE, POINT_STRIDE, type LineBatch, type PointBatch } from './renderer.js';
import type { Attributes } from './schema.js';
import { DEFAULT_THEME, parseColorOr, type ThemeTokens } from './theme.js';
import type { Timeline } from './timeline.js';

/** D34: a file glows for GLOW_MS of playback clock after a change. */
export const GLOW_MS = 2500;
/** D34: at most this many glow sprites per frame, newest first. */
export const MAX_GLOW = 2000;
const GLOW_ALPHA = 0.9;
const GLOW_WHITE_MIX = 0.35;
const FILE_SIZE = 0.9;
const DIR_SIZE = 1.4;
/** D33: per-directory bloom sprites. */
export const BLOOM_ALPHA = 0.16;
export const BLOOM_SPREAD = 2.2;
export const BLOOM_MIN_PX = 16;
export const BLOOM_MAX_PX = 128;
/** Largest total bloom sprite area per frame, CSS px² (SwiftShader holds 60 fps under it). */
export const BLOOM_FILL_BUDGET = 1_500_000;
const BLOOM_WHITE_MIX = 0.45;
/** D32: edge quad width in CSS pixels. */
export const EDGE_PX = 1.75;
const EDGE_ALPHA = 0.7;
const VERTICES_PER_EDGE = 6;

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
  private bloomData: Float32Array = new Float32Array(0);
  private bloomPx: Float32Array = new Float32Array(0);
  /** File positions from the last files() call; glow() reuses them in the same frame. */
  private positions: Float32Array = new Float32Array(0);
  private readonly dirColor;
  private readonly edgeColor;
  /** Color key each alive file slot was counted under; undefined when not counted. */
  private fileKey: (string | null | undefined)[] = [];
  /** Per directory slot: counts of its own alive files' non-null color keys. */
  private dirCounts: (Map<string, number> | undefined)[] = [];
  /** Directory slots whose own tint must be recomputed. */
  private readonly dirty = new Set<number>();
  private ownTint: (Rgb | null)[] = [];
  /** RGB per directory slot after refreshTints(). */
  private tint: Float32Array = new Float32Array(0);
  /** 1 where the slot has no tint anywhere below it and uses theme.edge. */
  private tintFallback: Uint8Array = new Uint8Array(0);

  constructor(
    private readonly timeline: Timeline,
    private readonly layout: Layout,
    private readonly theme: ThemeTokens,
    private readonly attributes: Attributes | undefined,
  ) {
    this.dirColor = parseColorOr(theme.directory, DEFAULT_THEME.directory);
    this.edgeColor = parseColorOr(theme.edge, DEFAULT_THEME.edge);
  }

  /** Recolors one file from its timeline state and updates its directory's key counts. */
  recolor(path: string, colorBy: string): void {
    const slot = this.layout.fileIndexOf(path);
    const state = this.timeline.alive.get(path);
    if (slot === -1 || !state) return;
    // `colors` is persistent per-slot state, so growing it must keep the colors already stored.
    this.colors = grow(this.colors, this.layout.fileCapacity * 3);
    const key = colorKeyFor({ path, lastAuthor: state.lastAuthor, lastCommit: state.lastCommit }, colorBy, this.attributes);
    const [r, g, b] = colorForKey(key, colorBy, this.theme);
    this.colors[slot * 3] = r;
    this.colors[slot * 3 + 1] = g;
    this.colors[slot * 3 + 2] = b;
    const old = this.fileKey[slot];
    if (old === key) return;
    const dir = this.layout.fileDirectory(slot);
    if (old !== undefined) this.uncount(dir, old);
    this.fileKey[slot] = key;
    this.count(dir, key, 1);
  }

  /** Forgets a file's key before layout.removeFile(path) frees its slot. */
  removeFile(path: string): void {
    const slot = this.layout.fileIndexOf(path);
    if (slot === -1) return;
    const old = this.fileKey[slot];
    if (old !== undefined) this.uncount(this.layout.fileDirectory(slot), old);
    this.fileKey[slot] = undefined;
  }

  private uncount(dir: number, key: string | null): void {
    this.count(dir, key, -1);
  }

  private count(dir: number, key: string | null, delta: number): void {
    this.dirty.add(dir);
    if (key === null) return;
    const counts = (this.dirCounts[dir] ??= new Map());
    const next = (counts.get(key) ?? 0) + delta;
    if (next > 0) counts.set(key, next);
    else counts.delete(key);
  }

  /** D31: recomputes dirty own tints, then the inherited tint of every alive directory. Call before edges(). */
  refreshTints(colorBy: string): void {
    const layout = this.layout;
    for (const dir of this.dirty) {
      let best: string | null = null;
      let bestCount = 0;
      for (const [key, n] of this.dirCounts[dir] ?? []) {
        if (n > bestCount || (n === bestCount && best !== null && key < best)) {
          best = key;
          bestCount = n;
        }
      }
      this.ownTint[dir] = best === null ? null : colorForKey(best, colorBy, this.theme);
    }
    this.dirty.clear();
    this.tint = growTo(this.tint, layout.directoryCapacity * 3);
    if (this.tintFallback.length < layout.directoryCapacity) this.tintFallback = new Uint8Array(Math.max(layout.directoryCapacity, this.tintFallback.length * 2));
    // Pre-order from the root; walking it backwards visits every child before its parent.
    const order: number[] = [0];
    for (let i = 0; i < order.length; i++) for (const child of layout.childrenOf(order[i])) order.push(child);
    const [er, eg, eb] = this.edgeColor;
    for (let i = order.length - 1; i >= 0; i--) {
      const dir = order[i];
      let source = this.ownTint[dir] ?? null;
      if (source === null) {
        let pick = -1;
        let pickRadius = -1;
        for (const child of layout.childrenOf(dir)) {
          if (this.tintFallback[child] === 1) continue;
          const radius = layout.subtreeCircle(child).r;
          if (radius > pickRadius || (radius === pickRadius && layout.directoryPath(child) < layout.directoryPath(pick))) {
            pick = child;
            pickRadius = radius;
          }
        }
        if (pick !== -1) source = [this.tint[pick * 3], this.tint[pick * 3 + 1], this.tint[pick * 3 + 2]];
      }
      this.tintFallback[dir] = source === null ? 1 : 0;
      const [r, g, b] = source ?? [er, eg, eb];
      this.tint[dir * 3] = r;
      this.tint[dir * 3 + 1] = g;
      this.tint[dir * 3 + 2] = b;
    }
  }

  /** The tint of a directory slot from the last refreshTints() (theme.edge when nothing below it has one). */
  directoryTint(slot: number): [number, number, number] {
    return [this.tint[slot * 3] ?? 0, this.tint[slot * 3 + 1] ?? 0, this.tint[slot * 3 + 2] ?? 0];
  }

  /** The stored RGB of a file slot (0..1 each). */
  fileColor(slot: number): [number, number, number] {
    return [this.colors[slot * 3] ?? 0, this.colors[slot * 3 + 1] ?? 0, this.colors[slot * 3 + 2] ?? 0];
  }

  /** Recolors every alive file and rebuilds every directory's key counts (call after a layout rebuild). */
  recolorAll(colorBy: string): void {
    this.fileKey = [];
    this.dirCounts = [];
    this.ownTint = [];
    this.dirty.clear();
    for (let slot = 0; slot < this.layout.directoryCapacity; slot++) if (this.layout.isDirectoryAlive(slot)) this.dirty.add(slot);
    for (const path of this.timeline.alive.keys()) this.recolor(path, colorBy);
  }

  /** Marks a file as just changed at playback clock `clockMs`, so it glows. */
  touch(path: string, clockMs: number): void {
    this.recent.delete(path);
    this.recent.set(path, clockMs);
  }

  /**
   * D34: rebuilds the glow set from the alive files after a seek or rebuild.
   * A file changed less than GLOW_MS of playback ago at 1x is seeded as if it
   * had been touched that long before `clockMs`.
   */
  resetRecent(t: number, secondsPerDay: number, clockMs: number): void {
    this.recent.clear();
    const msPerHistorySecond = (secondsPerDay * 1000) / 86_400;
    const touched: Array<[string, number]> = [];
    for (const [path, state] of this.timeline.alive) {
      const ageMs = (t - state.lastTouchedT) * msPerHistorySecond;
      if (ageMs < GLOW_MS) touched.push([path, clockMs - ageMs]);
    }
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

  /**
   * D33: one additive sprite per alive non-root directory with own files, at
   * the directory node, in its tint mixed 45% toward white. Its CSS diameter
   * is clamp(2 × discRadius × BLOOM_SPREAD × scale, 16, 128), shrunk
   * uniformly so the summed sprite area stays under BLOOM_FILL_BUDGET CSS px²
   * at any dpr. Not affected by reduced motion. Call after refreshTints().
   */
  bloom(view: { scale: number; dpr: number }): PointBatch {
    const layout = this.layout;
    const positions = layout.directoryPositions();
    this.bloomData = growTo(this.bloomData, layout.directoryCount * POINT_STRIDE);
    this.bloomPx = growTo(this.bloomPx, layout.directoryCount);
    const out = this.bloomData;
    const sizes = this.bloomPx;
    let n = 0;
    let fill = 0;
    for (let slot = 1; slot < layout.directoryCapacity; slot++) {
      if (!layout.isDirectoryAlive(slot)) continue;
      const disc = layout.discRadius(slot);
      if (disc <= NODE_RADIUS) continue;
      const px = Math.min(BLOOM_MAX_PX, Math.max(BLOOM_MIN_PX, 2 * disc * BLOOM_SPREAD * view.scale));
      sizes[n] = px;
      fill += px * px;
      const o = n * POINT_STRIDE;
      out[o] = positions[slot * 2];
      out[o + 1] = positions[slot * 2 + 1];
      out[o + 3] = this.tint[slot * 3] + (1 - this.tint[slot * 3]) * BLOOM_WHITE_MIX;
      out[o + 4] = this.tint[slot * 3 + 1] + (1 - this.tint[slot * 3 + 1]) * BLOOM_WHITE_MIX;
      out[o + 5] = this.tint[slot * 3 + 2] + (1 - this.tint[slot * 3 + 2]) * BLOOM_WHITE_MIX;
      out[o + 6] = BLOOM_ALPHA;
      n += 1;
    }
    const shrink = fill > BLOOM_FILL_BUDGET ? Math.sqrt(BLOOM_FILL_BUDGET / fill) : 1;
    for (let i = 0; i < n; i++) out[i * POINT_STRIDE + 2] = (sizes[i] * shrink) / view.scale;
    return { data: out, count: n, minPx: 1, maxPx: BLOOM_MAX_PX, additive: true, falloff: 'bloom' };
  }

  /**
   * D32: one quad (two triangles, six vertices) per parent→child edge,
   * EDGE_PX CSS pixels wide, shaded from the parent's tint to the child's.
   * `pxToWorld` is 1 / camera scale. Call after refreshTints().
   */
  edges(pxToWorld: number): LineBatch {
    const positions = this.layout.directoryPositions();
    const pairs = this.layout.edges();
    const edgeCount = pairs.length / 2;
    this.edgeData = growTo(this.edgeData, edgeCount * VERTICES_PER_EDGE * LINE_STRIDE);
    const out = this.edgeData;
    const half = (EDGE_PX / 2) * pxToWorld;
    let o = 0;
    const vertex = (x: number, y: number, dir: number): void => {
      out[o] = x;
      out[o + 1] = y;
      out[o + 2] = this.tint[dir * 3];
      out[o + 3] = this.tint[dir * 3 + 1];
      out[o + 4] = this.tint[dir * 3 + 2];
      out[o + 5] = this.tintFallback[dir] === 1 ? this.edgeColor[3] : EDGE_ALPHA;
      o += LINE_STRIDE;
    };
    for (let i = 0; i < edgeCount; i++) {
      const child = pairs[i * 2];
      const parent = pairs[i * 2 + 1];
      const px = positions[parent * 2];
      const py = positions[parent * 2 + 1];
      const cx = positions[child * 2];
      const cy = positions[child * 2 + 1];
      const length = Math.hypot(cx - px, cy - py);
      const [dx, dy] = length < 1e-9 ? [1, 0] : [(cx - px) / length, (cy - py) / length];
      const nx = -dy * half;
      const ny = dx * half;
      vertex(px + nx, py + ny, parent);
      vertex(px - nx, py - ny, parent);
      vertex(cx - nx, cy - ny, child);
      vertex(px + nx, py + ny, parent);
      vertex(cx - nx, cy - ny, child);
      vertex(cx + nx, cy + ny, child);
    }
    return { data: out, count: edgeCount * VERTICES_PER_EDGE };
  }

  /**
   * D34: additive glow for files touched less than GLOW_MS of playback clock
   * before `clockMs`, at most MAX_GLOW sprites (the newest), in the file color
   * mixed 35% toward white. Drops expired entries. Call after files().
   */
  glow(clockMs: number, enabled: boolean): PointBatch {
    const batch: PointBatch = { data: this.glowData, count: 0, minPx: 8, maxPx: 24, additive: true };
    if (!enabled) return batch;
    let visible = 0;
    for (const [path, at] of this.recent) {
      const age = clockMs - at;
      if (age >= GLOW_MS || this.layout.fileIndexOf(path) === -1) this.recent.delete(path);
      else if (age >= 0) visible += 1;
    }
    const positions = this.positions;
    this.glowData = growTo(this.glowData, Math.min(visible, MAX_GLOW) * POINT_STRIDE);
    batch.data = this.glowData;
    // `recent` is ordered oldest first; skip the oldest so the newest MAX_GLOW remain.
    let skip = Math.max(0, visible - MAX_GLOW);
    for (const [path, at] of this.recent) {
      const age = clockMs - at;
      if (age < 0) continue; // touched after clockMs; not yet visible
      if (skip > 0) {
        skip -= 1;
        continue;
      }
      const slot = this.layout.fileIndexOf(path);
      const o = batch.count * POINT_STRIDE;
      batch.data[o] = positions[slot * 2];
      batch.data[o + 1] = positions[slot * 2 + 1];
      batch.data[o + 2] = FILE_SIZE * 6;
      batch.data[o + 3] = this.colors[slot * 3] + (1 - this.colors[slot * 3]) * GLOW_WHITE_MIX;
      batch.data[o + 4] = this.colors[slot * 3 + 1] + (1 - this.colors[slot * 3 + 1]) * GLOW_WHITE_MIX;
      batch.data[o + 5] = this.colors[slot * 3 + 2] + (1 - this.colors[slot * 3 + 2]) * GLOW_WHITE_MIX;
      batch.data[o + 6] = GLOW_ALPHA * (1 - age / GLOW_MS);
      batch.count += 1;
    }
    return batch;
  }
}
