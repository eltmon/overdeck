import { describe, expect, it } from 'vitest';
import { colorForKey } from '../core/colors.js';
import { Layout, NODE_RADIUS } from '../core/layout.js';
import { LINE_STRIDE, POINT_STRIDE } from '../core/renderer.js';
import { BLOOM_ALPHA, BLOOM_FILL_BUDGET, BLOOM_MAX_PX, BLOOM_MIN_PX, EDGE_PX, GLOW_MS, MAX_GLOW, Scene } from '../core/scene.js';
import type { TimelapseEvent } from '../core/schema.js';
import { DEFAULT_THEME, parseColorOr } from '../core/theme.js';
import { Timeline } from '../core/timeline.js';

const EXTENSIONS = ['ts', 'md', 'json', 'css'];

/** 300 adds over 100 commits with some deletes, so the file capacity doubles many times. */
function events(): TimelapseEvent[] {
  const out: TimelapseEvent[] = [];
  for (let c = 0; c < 100; c++) {
    for (let k = 0; k < 3; k++) {
      const i = c * 3 + k;
      out.push({ t: 1_000 + c * 60, path: `d${i % 7}/f${i}.${EXTENSIONS[i % EXTENSIONS.length]}`, action: 'A', commit: `c${c}` });
    }
    if (c % 10 === 9) out.push({ t: 1_000 + c * 60, path: `d${c % 7}/f${c}.${EXTENSIONS[c % EXTENSIONS.length]}`, action: 'D', commit: `c${c}` });
  }
  return out;
}

describe('Scene colors during forward playback', () => {
  it('keeps every alive file colored across file-capacity growth, with no seek', () => {
    const timeline = new Timeline(events());
    const layout = new Layout();
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    // The same calls mount.ts stepTo() makes for each frame.
    for (let t = timeline.firstT; t <= timeline.endT; t += 60) {
      const changes = timeline.applyUntil(t);
      for (const path of changes.removed) layout.removeFile(path);
      for (const path of changes.added) {
        layout.addFile(path);
        scene.recolor(path, 'extension');
      }
      for (const path of changes.touched) scene.recolor(path, 'extension');
    }
    expect(layout.fileCapacity).toBeGreaterThan(256);
    const black: string[] = [];
    for (let slot = 0; slot < layout.fileCapacity; slot++) {
      if (!layout.isFileAlive(slot)) continue;
      const [r, g, b] = scene.fileColor(slot);
      if (r === 0 && g === 0 && b === 0) black.push(layout.filePath(slot));
    }
    expect(black).toEqual([]);
    expect(scene.files().count).toBe(layout.fileCount);
  });
});

/** Steps the scene forward the way mount.ts stepTo() does. */
function playForward(timeline: Timeline, layout: Layout, scene: Scene, colorBy: string, step: number, from = timeline.firstT, until = timeline.endT): void {
  for (let t = from; t <= until; t += step) {
    const changes = timeline.applyUntil(t);
    for (const path of changes.removed) {
      scene.removeFile(path);
      layout.removeFile(path);
    }
    for (const path of changes.added) {
      layout.addFile(path);
      scene.recolor(path, colorBy);
    }
    for (const path of changes.touched) scene.recolor(path, colorBy);
  }
}

/** Adds, an author-changing edit, a whole directory deleted (its slot freed) and a new directory that reuses the slot. */
function tintEvents(): TimelapseEvent[] {
  const add = (t: number, path: string, author = 'ann'): TimelapseEvent => ({ t, path, action: 'A', author, commit: `c${t}` });
  return [
    add(1000, 'a/x1.ts'),
    add(1000, 'a/x2.ts'),
    add(1000, 'a/x3.ts'),
    add(1000, 'a/y.md', 'bob'),
    add(1000, 'b/c/z.json'),
    add(1000, 'b/c/z2.json'),
    add(1000, 'b/s/w.css'),
    add(1000, 'd/q.css'),
    add(1000, 'd/q2.css'),
    { t: 2000, path: 'a/x1.ts', action: 'M', author: 'bob', commit: 'c2000' },
    { t: 2000, path: 'a/y.md', action: 'D', commit: 'c2000' },
    { t: 3000, path: 'd/q.css', action: 'D', commit: 'c3000' },
    { t: 3000, path: 'd/q2.css', action: 'D', commit: 'c3000' },
    add(4000, 'e/n.md', 'cat'),
    add(4000, 'e/m.md', 'cat'),
    add(4000, 'e/k.ts', 'cat'),
  ];
}

function tintOf(scene: Scene, layout: Layout, path: string): [number, number, number] {
  return scene.directoryTint(layout.directoryIndexOf(path));
}

function close(actual: [number, number, number], expected: [number, number, number]): void {
  for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], 5);
}

describe('Scene tints and edges (PAN-6688 D31, D32)', () => {
  it('incremental tints after forward playback equal a full recolorAll, including a reused directory slot', () => {
    const timeline = new Timeline(tintEvents());
    const layout = new Layout();
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    playForward(timeline, layout, scene, 'extension', 500, timeline.firstT, 1500);
    const dSlot = layout.directoryIndexOf('d');
    expect(dSlot).not.toBe(-1);
    playForward(timeline, layout, scene, 'extension', 500, 2000);
    expect(layout.directoryIndexOf('d')).toBe(-1);
    expect(layout.directoryIndexOf('e')).toBe(dSlot);
    scene.refreshTints('extension');
    const full = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    full.recolorAll('extension');
    full.refreshTints('extension');
    for (let slot = 0; slot < layout.directoryCapacity; slot++) {
      if (!layout.isDirectoryAlive(slot)) continue;
      expect(scene.directoryTint(slot), layout.directoryPath(slot)).toEqual(full.directoryTint(slot));
    }
    // 'e' (2 .md, 1 .ts) reused d's slot and has the .md color, not d's .css.
    close(tintOf(scene, layout, 'e'), colorForKey('md', 'extension', DEFAULT_THEME));
  });

  it('gives a directory the color of its most common own file type', () => {
    const timeline = new Timeline([
      ...['x1.ts', 'x2.ts', 'x3.ts', 'y.md'].map((name): TimelapseEvent => ({ t: 1000, path: `a/${name}`, action: 'A' })),
    ]);
    const layout = new Layout();
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    playForward(timeline, layout, scene, 'extension', 1000);
    scene.refreshTints('extension');
    close(tintOf(scene, layout, 'a'), colorForKey('ts', 'extension', DEFAULT_THEME));
  });

  it('gives a directory with only subdirectories the tint of its child with the largest subtree', () => {
    const events: TimelapseEvent[] = [
      ...['1', '2', '3', '4', '5', '6'].map((n): TimelapseEvent => ({ t: 1000, path: `p/big/f${n}.json`, action: 'A' })),
      { t: 1000, path: 'p/small/g.css', action: 'A' },
    ];
    const timeline = new Timeline(events);
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys());
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('extension');
    scene.refreshTints('extension');
    const big = layout.directoryIndexOf('p/big');
    const small = layout.directoryIndexOf('p/small');
    expect(layout.subtreeCircle(big).r).toBeGreaterThan(layout.subtreeCircle(small).r);
    close(tintOf(scene, layout, 'p'), colorForKey('json', 'extension', DEFAULT_THEME));
    // The root has no own files either, so it inherits along the same path.
    close(scene.directoryTint(0), colorForKey('json', 'extension', DEFAULT_THEME));
  });

  it('emits six vertices per edge with a gradient and no NaN', () => {
    const timeline = new Timeline(tintEvents());
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys());
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('extension');
    scene.refreshTints('extension');
    const batch = scene.edges(1);
    expect(batch.count).toBe(6 * (layout.directoryCount - 1));
    for (let i = 0; i < batch.count * LINE_STRIDE; i++) expect(Number.isNaN(batch.data[i])).toBe(false);
    // The first vertex sits at the parent end and the third at the child end.
    const pairs = layout.edges();
    const [child, parent] = [pairs[0], pairs[1]];
    const at = (v: number) => [batch.data[v * LINE_STRIDE + 2], batch.data[v * LINE_STRIDE + 3], batch.data[v * LINE_STRIDE + 4]];
    expect(at(0)).toEqual(scene.directoryTint(parent));
    expect(at(2)).toEqual(scene.directoryTint(child));
    // The quad is EDGE_PX wide at pxToWorld 1: vertices 0 and 1 are EDGE_PX apart.
    const d = Math.hypot(batch.data[0] - batch.data[LINE_STRIDE], batch.data[1] - batch.data[LINE_STRIDE + 1]);
    expect(d).toBeCloseTo(EDGE_PX, 4);
  });

  it('switches the tints to author colors on recolorAll("author")', () => {
    const timeline = new Timeline(tintEvents());
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys());
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('extension');
    scene.refreshTints('extension');
    const before = tintOf(scene, layout, 'e');
    scene.recolorAll('author');
    scene.refreshTints('author');
    close(tintOf(scene, layout, 'e'), colorForKey('cat', 'author', DEFAULT_THEME));
    expect(tintOf(scene, layout, 'e')).not.toEqual(before);
    // 'a' holds x1.ts (bob after the edit), x2.ts and x3.ts (ann): ann wins.
    close(tintOf(scene, layout, 'a'), colorForKey('ann', 'author', DEFAULT_THEME));
  });

  it('falls back to theme.edge, with its own alpha, for a directory with no tinted files below it', () => {
    // No author on these files, so under colorBy 'author' every key is null.
    const timeline = new Timeline([
      { t: 1000, path: 'n/o/a.ts', action: 'A' },
      { t: 1000, path: 'n/o/b.ts', action: 'A' },
    ]);
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys());
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('author');
    scene.refreshTints('author');
    const [r, g, b, a] = parseColorOr(DEFAULT_THEME.edge, DEFAULT_THEME.edge);
    close(tintOf(scene, layout, 'n/o'), [r, g, b]);
    close(tintOf(scene, layout, 'n'), [r, g, b]);
    const batch = scene.edges(1);
    for (let v = 0; v < batch.count; v++) expect(batch.data[v * LINE_STRIDE + 5]).toBeCloseTo(a, 5);
  });
});

describe('Scene bloom (PAN-6688 D33)', () => {
  /** A tree with many directories, so the budget binds at large scales. */
  function bigScene(): { scene: Scene; layout: Layout } {
    const events: TimelapseEvent[] = [];
    for (let d = 0; d < 400; d++) for (let f = 0; f < 3 + (d % 5); f++) events.push({ t: 1000, path: `g${d % 9}/d${d}/f${f}.${EXTENSIONS[f % 4]}`, action: 'A' });
    events.push({ t: 1000, path: 'root.ts', action: 'A' });
    const timeline = new Timeline(events);
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys(), 20);
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('extension');
    scene.refreshTints('extension');
    return { scene, layout };
  }

  it('keeps the summed sprite area within the fill budget at any scale and dpr', () => {
    const { scene } = bigScene();
    for (const scale of [0.05, 0.42, 1, 3, 10, 40]) {
      for (const dpr of [1, 2, 3]) {
        const batch = scene.bloom({ scale, dpr });
        let fill = 0;
        for (let i = 0; i < batch.count; i++) fill += (batch.data[i * POINT_STRIDE + 2] * scale) ** 2;
        expect(fill, `scale ${scale} dpr ${dpr}`).toBeLessThanOrEqual(BLOOM_FILL_BUDGET * 1.0001);
        expect(batch.minPx).toBe(1);
        expect(batch.maxPx).toBe(BLOOM_MAX_PX);
        expect(batch.falloff).toBe('bloom');
        expect(batch.additive).toBe(true);
      }
    }
    // At a large scale the budget binds; at a small one every sprite keeps its unshrunk size.
    const large = scene.bloom({ scale: 40, dpr: 1 });
    let largeFill = 0;
    for (let i = 0; i < large.count; i++) largeFill += (large.data[i * POINT_STRIDE + 2] * 40) ** 2;
    expect(largeFill).toBeGreaterThan(BLOOM_FILL_BUDGET * 0.999);
  });

  it('skips the root and directories with no own files, and mixes each tint 45% toward white', () => {
    const { scene, layout } = bigScene();
    const batch = scene.bloom({ scale: 1, dpr: 1 });
    const positions = layout.directoryPositions();
    const expectedSlots: number[] = [];
    for (let slot = 1; slot < layout.directoryCapacity; slot++) {
      if (layout.isDirectoryAlive(slot) && layout.discRadius(slot) > NODE_RADIUS) expectedSlots.push(slot);
    }
    // The g* parents hold only subdirectories, so they get no sprite.
    expect(layout.discRadius(layout.directoryIndexOf('g0'))).toBe(NODE_RADIUS);
    expect(batch.count).toBe(expectedSlots.length);
    expectedSlots.forEach((slot, i) => {
      const o = i * POINT_STRIDE;
      expect(batch.data[o]).toBe(positions[slot * 2]);
      expect(batch.data[o + 1]).toBe(positions[slot * 2 + 1]);
      const tint = scene.directoryTint(slot);
      for (let c = 0; c < 3; c++) expect(batch.data[o + 3 + c]).toBeCloseTo(tint[c] + (1 - tint[c]) * 0.45, 5);
      expect(batch.data[o + 6]).toBeCloseTo(BLOOM_ALPHA, 6);
    });
  });

  it('clamps unshrunk sprites to BLOOM_MIN_PX-BLOOM_MAX_PX CSS px', () => {
    const { scene } = bigScene();
    const batch = scene.bloom({ scale: 0.05, dpr: 1 });
    for (let i = 0; i < batch.count; i++) expect(batch.data[i * POINT_STRIDE + 2] * 0.05).toBeCloseTo(BLOOM_MIN_PX, 3);
  });
});

describe('Scene glow on the playback clock (PAN-6688 D34)', () => {
  /** Files spread over the last few history days before endT, so a seek seeds some glow. */
  function glowScene(fileCount = 40): { scene: Scene; layout: Layout; timeline: Timeline } {
    const events: TimelapseEvent[] = [];
    for (let i = 0; i < fileCount; i++) events.push({ t: 100_000 + i * 600, path: `s${i % 5}/f${i}.ts`, action: 'A' });
    const timeline = new Timeline(events);
    timeline.seek(timeline.endT);
    const layout = new Layout();
    layout.rebuild(timeline.alive.keys(), 5);
    const scene = new Scene(timeline, layout, DEFAULT_THEME, undefined);
    scene.recolorAll('extension');
    scene.files();
    return { scene, layout, timeline };
  }

  const alphas = (batch: { data: Float32Array; count: number }): number[] =>
    Array.from({ length: batch.count }, (_, i) => batch.data[i * POINT_STRIDE + 6]);

  it('seeds the glow on seek independently of the clock', () => {
    const { scene, timeline } = glowScene();
    scene.resetRecent(timeline.endT, 0.3, 0);
    const a = alphas(scene.glow(0, true));
    scene.resetRecent(timeline.endT, 0.3, 123_456);
    const b = alphas(scene.glow(123_456, true));
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBe(a.length);
    a.forEach((alpha, i) => expect(b[i]).toBeCloseTo(alpha, 6));
  });

  it('fades a touched file over GLOW_MS and freezes while the clock stands still', () => {
    const { scene, layout } = glowScene(1);
    scene.resetRecent(0, 0.3, 0); // nothing seeded: t 0 is before every change
    const path = layout.filePath(0);
    scene.touch(path, 0);
    expect(alphas(scene.glow(0, true))).toEqual([expect.closeTo(0.9, 6)]);
    const first = alphas(scene.glow(1250, true));
    expect(first).toEqual([expect.closeTo(0.45, 6)]);
    expect(alphas(scene.glow(1250, true))).toEqual(first);
    expect(scene.glow(GLOW_MS, true).count).toBe(0);
  });

  it('draws the sprite at 8-24 px in the file color mixed 35% toward white', () => {
    const { scene, layout } = glowScene(1);
    scene.resetRecent(0, 0.3, 0);
    scene.touch(layout.filePath(0), 0);
    const batch = scene.glow(0, true);
    expect([batch.minPx, batch.maxPx, batch.additive]).toEqual([8, 24, true]);
    const color = scene.fileColor(0);
    for (let c = 0; c < 3; c++) expect(batch.data[3 + c]).toBeCloseTo(color[c] + (1 - color[c]) * 0.35, 5);
  });

  it('caps the glow at MAX_GLOW sprites, the newest ones, and draws none when disabled', () => {
    const { scene, layout } = glowScene(MAX_GLOW + 300);
    scene.resetRecent(0, 0.3, 0);
    for (let slot = 0; slot < layout.fileCapacity; slot++) scene.touch(layout.filePath(slot), slot * 0.5);
    const clock = (layout.fileCapacity - 1) * 0.5;
    const batch = scene.glow(clock, true);
    expect(batch.count).toBe(MAX_GLOW);
    const values = alphas(batch);
    // Newest first in age means the smallest alpha drawn belongs to the oldest kept touch.
    const oldestKept = layout.fileCapacity - MAX_GLOW;
    expect(Math.min(...values)).toBeCloseTo(0.9 * (1 - (clock - oldestKept * 0.5) / GLOW_MS), 5);
    expect(scene.glow(clock, false).count).toBe(0);
  });
});
