import { describe, expect, it } from 'vitest';
import { colorForKey } from '../core/colors.js';
import { Layout } from '../core/layout.js';
import { LINE_STRIDE } from '../core/renderer.js';
import { EDGE_PX, Scene } from '../core/scene.js';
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
