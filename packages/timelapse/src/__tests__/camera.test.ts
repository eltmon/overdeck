import { describe, expect, it } from 'vitest';
import { AUTO_MAX_SCALE, Camera, MAX_SCALE, MIN_SCALE } from '../core/camera.js';

const viewport = { width: 800, height: 600 };

describe('Camera', () => {
  it('fit centers the bounds and fills the viewport minus 8% padding on the limiting axis', () => {
    const camera = new Camera();
    const bounds = { minX: -50, minY: 10, maxX: 150, maxY: 60 }; // 200 x 50: width limits
    camera.fit(bounds, viewport);
    expect(camera.x).toBe(50);
    expect(camera.y).toBe(35);
    expect(camera.scale).toBeCloseTo((800 / 200) * 0.92, 9);
    const left = camera.worldToScreen(bounds.minX, 35);
    const right = camera.worldToScreen(bounds.maxX, 35);
    expect(right.x - left.x).toBeCloseTo(800 * 0.92, 6);
    expect((left.x + right.x) / 2).toBeCloseTo(400, 9);
    const tall = { minX: 0, minY: 0, maxX: 10, maxY: 100 }; // height limits
    camera.fit(tall, viewport);
    expect(camera.scale).toBeCloseTo((600 / 100) * 0.92, 9);
  });

  it('zoomAt keeps the world point under the cursor fixed and clamps the scale', () => {
    const camera = new Camera();
    camera.fit({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, viewport);
    const anchor = camera.screenToWorld(120, 455);
    camera.zoomAt(120, 455, 2);
    const back = camera.worldToScreen(anchor.x, anchor.y);
    expect(Math.abs(back.x - 120)).toBeLessThan(1e-6);
    expect(Math.abs(back.y - 455)).toBeLessThan(1e-6);
    expect(camera.mode).toBe('user');
    for (let i = 0; i < 40; i++) camera.zoomAt(10, 10, 2);
    expect(camera.scale).toBe(MAX_SCALE);
    for (let i = 0; i < 80; i++) camera.zoomAt(10, 10, 0.5);
    expect(camera.scale).toBe(MIN_SCALE);
  });

  it('round-trips screenToWorld(worldToScreen(p))', () => {
    const camera = new Camera();
    camera.setViewport(1280, 720);
    camera.x = 13.5;
    camera.y = -7.25;
    camera.scale = 3.3;
    for (const [x, y] of [[0, 0], [100, -40], [-1e3, 2e3]]) {
      const s = camera.worldToScreen(x, y);
      const w = camera.screenToWorld(s.x, s.y);
      expect(w.x).toBeCloseTo(x, 9);
      expect(w.y).toBeCloseTo(y, 9);
    }
  });

  it('pans by screen pixels in user mode', () => {
    const camera = new Camera();
    camera.fit({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, viewport);
    const before = camera.worldToScreen(10, 10);
    camera.pan(30, -20);
    const after = camera.worldToScreen(10, 10);
    expect(after.x - before.x).toBeCloseTo(30, 9);
    expect(after.y - before.y).toBeCloseTo(-20, 9);
    expect(camera.mode).toBe('user');
  });

  it('eases toward the target in auto and focus modes and holds in user mode', () => {
    const camera = new Camera();
    camera.setViewport(800, 600);
    const target = { minX: 100, minY: 100, maxX: 200, maxY: 200 };
    const goal = camera.targetFor(target);
    expect(goal.scale).toBeLessThanOrEqual(AUTO_MAX_SCALE);
    camera.update(400, target);
    // One time constant covers 1 - 1/e of the distance.
    expect(camera.x).toBeCloseTo(goal.x * (1 - Math.exp(-1)), 6);
    for (let i = 0; i < 100; i++) camera.update(100, target);
    expect(camera.x).toBeCloseTo(goal.x, 6);
    expect(camera.scale).toBeCloseTo(goal.scale, 6);
    camera.mode = 'user';
    expect(camera.update(100, { minX: 0, minY: 0, maxX: 1, maxY: 1 })).toBe(false);
    expect(camera.x).toBeCloseTo(goal.x, 6);
  });

  it('caps the zoom at AUTO_MAX_SCALE in auto mode only', () => {
    const camera = new Camera();
    camera.setViewport(800, 600);
    const tiny = { minX: 0, minY: 0, maxX: 20, maxY: 20 };
    camera.snap(tiny);
    expect(camera.scale).toBe(AUTO_MAX_SCALE);
    camera.mode = 'focus';
    camera.snap(tiny);
    expect(camera.scale).toBeCloseTo((600 / 20) * 0.92, 9);
  });
});
