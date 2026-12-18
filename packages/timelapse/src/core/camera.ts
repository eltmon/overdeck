/**
 * The 2D camera: a world point at the viewport center and a scale in screen
 * pixels per world unit.
 *
 * Modes:
 * - 'auto' eases toward the bounds of the whole tree (fit);
 * - 'focus' eases toward the bounds of one subtree;
 * - 'user' holds still after the user zoomed or panned.
 * update() takes the elapsed wall time as an argument (D4).
 */

import type { Bounds } from './layout.js';

export type CameraMode = 'auto' | 'user' | 'focus';

export interface Viewport {
  width: number;
  height: number;
}

export const MIN_SCALE = 0.02;
export const MAX_SCALE = 40;
/** Easing time constant in wall milliseconds. */
export const EASE_MS = 400;

export function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

export class Camera {
  x = 0;
  y = 0;
  scale = 1;
  mode: CameraMode = 'auto';
  viewport: Viewport = { width: 1, height: 1 };

  setViewport(width: number, height: number): void {
    this.viewport = { width: Math.max(1, width), height: Math.max(1, height) };
  }

  /** The camera that shows `bounds` centered, filling the viewport minus `padding` on the limiting axis. */
  fitTarget(bounds: Bounds, viewport: Viewport = this.viewport, padding = 0.08): { x: number; y: number; scale: number } {
    const width = Math.max(bounds.maxX - bounds.minX, 1e-6);
    const height = Math.max(bounds.maxY - bounds.minY, 1e-6);
    const scale = clampScale(Math.min(viewport.width / width, viewport.height / height) * (1 - padding));
    return { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2, scale };
  }

  /** Moves the camera straight to the fit of `bounds`, with no easing. */
  fit(bounds: Bounds, viewport: Viewport = this.viewport, padding = 0.08): void {
    this.viewport = viewport;
    const target = this.fitTarget(bounds, viewport, padding);
    this.x = target.x;
    this.y = target.y;
    this.scale = target.scale;
  }

  worldToScreen(wx: number, wy: number): { x: number; y: number } {
    return {
      x: (wx - this.x) * this.scale + this.viewport.width / 2,
      y: (wy - this.y) * this.scale + this.viewport.height / 2,
    };
  }

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.viewport.width / 2) / this.scale + this.x,
      y: (sy - this.viewport.height / 2) / this.scale + this.y,
    };
  }

  /** Zooms by `factor` keeping the world point under (sx, sy) fixed. Switches to 'user' mode. */
  zoomAt(sx: number, sy: number, factor: number): void {
    const anchor = this.screenToWorld(sx, sy);
    this.scale = clampScale(this.scale * factor);
    this.x = anchor.x - (sx - this.viewport.width / 2) / this.scale;
    this.y = anchor.y - (sy - this.viewport.height / 2) / this.scale;
    this.mode = 'user';
  }

  /** Moves the view by screen pixels (drag direction). Switches to 'user' mode. */
  pan(dx: number, dy: number): void {
    this.x -= dx / this.scale;
    this.y -= dy / this.scale;
    this.mode = 'user';
  }

  /**
   * In 'auto' and 'focus' modes, eases toward the fit of `targetBounds` with
   * time constant EASE_MS. In 'user' mode it does not move. Returns true when the camera moved.
   */
  update(dtMs: number, targetBounds: Bounds): boolean {
    if (this.mode === 'user') return false;
    const target = this.fitTarget(targetBounds);
    const alpha = 1 - Math.exp(-Math.max(0, dtMs) / EASE_MS);
    const before = this.x + this.y + this.scale;
    this.x += (target.x - this.x) * alpha;
    this.y += (target.y - this.y) * alpha;
    this.scale = Math.exp(Math.log(this.scale) + (Math.log(target.scale) - Math.log(this.scale)) * alpha);
    return this.x + this.y + this.scale !== before;
  }
}
