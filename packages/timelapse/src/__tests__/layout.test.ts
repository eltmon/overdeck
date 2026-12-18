import { describe, expect, it } from 'vitest';
import { FILE_SPACING, Layout, NODE_RADIUS, hash32, parentPath } from '../core/layout.js';
import { realisticTree } from './fixtures/layout-tree.js';

function settled(paths: string[], ticks = 300): Layout {
  const layout = new Layout();
  for (const path of [...paths].sort()) layout.addFile(path);
  layout.coldReset();
  layout.settle(ticks);
  return layout;
}

function aliveDirectories(layout: Layout): number[] {
  const slots: number[] = [];
  for (let s = 0; s < layout.directoryCapacity; s++) if (layout.isDirectoryAlive(s)) slots.push(s);
  return slots;
}

function isAncestor(layout: Layout, ancestor: number, slot: number): boolean {
  for (let p = layout.directoryParent(slot); p >= 0; p = layout.directoryParent(p)) if (p === ancestor) return true;
  return false;
}

describe('hash32 and parentPath', () => {
  it('hashes FNV-1a over UTF-16 code units', () => {
    expect(hash32('')).toBe(0x811c9dc5);
    expect(hash32('a')).toBe(0xe40c292c);
    expect(hash32('src/lib')).toBe(hash32('src/lib'));
    expect(hash32('src/lib')).not.toBe(hash32('src/lix'));
  });

  it('returns the parent directory path', () => {
    expect(parentPath('a/b/c.ts')).toBe('a/b');
    expect(parentPath('c.ts')).toBe('');
  });
});

describe('Layout on a tree shaped like the real one', () => {
  const layout = settled(realisticTree());

  it('has the fixture shape', () => {
    expect(layout.directoryCount).toBe(301); // 300 directories plus the root
    expect(layout.fileCount).toBe(realisticTree().length);
  });

  it('keeps directory discs from different subtrees apart and comes to rest within 300 ticks', () => {
    const positions = layout.directoryPositions();
    const dirs = aliveDirectories(layout);
    let worst = 0;
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const a = dirs[i];
        const b = dirs[j];
        if (isAncestor(layout, a, b) || isAncestor(layout, b, a)) continue;
        const ra = layout.discRadius(a);
        const rb = layout.discRadius(b);
        const d = Math.hypot(positions[a * 2] - positions[b * 2], positions[a * 2 + 1] - positions[b * 2 + 1]);
        worst = Math.max(worst, (ra + rb - d) / Math.min(ra, rb));
      }
    }
    expect(worst).toBeLessThanOrEqual(0.1);
    expect(layout.maxSpeed).toBeLessThan(0.05);
  });

  it('keeps sibling directories at least two node radii apart', () => {
    const positions = layout.directoryPositions();
    const dirs = aliveDirectories(layout);
    for (const a of dirs) {
      for (const b of dirs) {
        if (a >= b || layout.directoryParent(a) !== layout.directoryParent(b)) continue;
        const d = Math.hypot(positions[a * 2] - positions[b * 2], positions[a * 2 + 1] - positions[b * 2 + 1]);
        expect(d).toBeGreaterThanOrEqual(2 * NODE_RADIUS);
      }
    }
  });

  it('places every file of a 1,281-file directory inside its disc radius', () => {
    const dir = layout.directoryIndexOf('.pan/drafts');
    const radius = layout.discRadius(dir);
    expect(radius).toBeCloseTo(FILE_SPACING * Math.sqrt(1281) + NODE_RADIUS, 6);
    const dirs = layout.directoryPositions();
    const files = layout.filePositions();
    let count = 0;
    for (let f = 0; f < layout.fileCapacity; f++) {
      if (!layout.isFileAlive(f) || layout.fileDirectory(f) !== dir) continue;
      count += 1;
      const d = Math.hypot(files[f * 2] - dirs[dir * 2], files[f * 2 + 1] - dirs[dir * 2 + 1]);
      expect(d).toBeLessThanOrEqual(radius);
    }
    expect(count).toBe(1281);
  });

  it('keeps each subtree inside its enclosing circle', () => {
    const positions = layout.directoryPositions();
    for (const s of aliveDirectories(layout)) {
      const circle = layout.subtreeCircle(s);
      for (const t of aliveDirectories(layout)) {
        if (t !== s && !isAncestor(layout, s, t)) continue;
        const reach = Math.hypot(positions[t * 2] - circle.x, positions[t * 2 + 1] - circle.y) + layout.discRadius(t);
        expect(reach).toBeLessThanOrEqual(circle.r * 1.001 + 1e-6);
      }
    }
  });
});

describe('Layout determinism', () => {
  it('gives identical arrays with no NaN from two coldReset + settle(300) runs', () => {
    const a = settled(realisticTree());
    const b = settled(realisticTree());
    expect(Array.from(a.directoryPositions())).toEqual(Array.from(b.directoryPositions()));
    expect(Array.from(a.filePositions())).toEqual(Array.from(b.filePositions()));
    expect(a.directoryPositions().some(Number.isNaN)).toBe(false);
    expect(a.filePositions().some(Number.isNaN)).toBe(false);
  });

  it('gives identical arrays from rebuild() whatever the layout held before', () => {
    const tree = realisticTree();
    const fresh = new Layout();
    fresh.rebuild(tree, 50);

    const reused = new Layout();
    for (const path of ['zzz/a.ts', 'src/lib/m3/f0.ts', 'other/x/y.md']) reused.addFile(path);
    reused.settle(20);
    reused.removeFile('zzz/a.ts');
    reused.rebuild([...tree].reverse(), 50);

    expect(Array.from(reused.directoryPositions())).toEqual(Array.from(fresh.directoryPositions()));
    expect(Array.from(reused.filePositions())).toEqual(Array.from(fresh.filePositions()));
    expect(Array.from(reused.edges())).toEqual(Array.from(fresh.edges()));
  });
});

describe('Layout tree changes', () => {
  it('removes a directory and every ancestor whose subtree became empty', () => {
    const layout = new Layout();
    layout.addFile('a/b/c/only.ts');
    layout.addFile('a/keep.ts');
    expect(layout.directoryIndexOf('a/b/c')).not.toBe(-1);
    layout.removeFile('a/b/c/only.ts');
    expect(layout.directoryIndexOf('a/b/c')).toBe(-1);
    expect(layout.directoryIndexOf('a/b')).toBe(-1);
    expect(layout.directoryIndexOf('a')).not.toBe(-1);
    expect(layout.fileIndexOf('a/b/c/only.ts')).toBe(-1);
    layout.removeFile('a/keep.ts');
    expect(layout.directoryIndexOf('a')).toBe(-1);
    expect(layout.directoryCount).toBe(1); // the root stays
  });

  it('removeDirectory drops the subtree and its files', () => {
    const layout = new Layout();
    layout.addFile('a/b/one.ts');
    layout.addFile('a/b/c/two.ts');
    layout.addFile('z.ts');
    layout.removeDirectory('a/b');
    expect(layout.fileCount).toBe(1);
    expect(layout.directoryIndexOf('a')).toBe(-1);
    expect(layout.directoryIndexOf('a/b/c')).toBe(-1);
  });

  it('keeps the remaining files inside the disc after a delete', () => {
    const layout = new Layout();
    for (let i = 0; i < 40; i++) layout.addFile(`d/f${i}.ts`);
    for (let i = 0; i < 40; i += 3) layout.removeFile(`d/f${i}.ts`);
    layout.coldReset();
    const dir = layout.directoryIndexOf('d');
    const dirs = layout.directoryPositions();
    const files = layout.filePositions();
    for (let f = 0; f < layout.fileCapacity; f++) {
      if (!layout.isFileAlive(f)) continue;
      expect(Math.hypot(files[f * 2] - dirs[dir * 2], files[f * 2 + 1] - dirs[dir * 2 + 1])).toBeLessThanOrEqual(layout.discRadius(dir));
    }
  });

  it('lets settled directories sleep and wakes a sleeping parent when a child is added', () => {
    const layout = settled(['a/x.ts', 'a/y.ts', 'b/z.ts', 'a/c/w.ts'], 300);
    expect(layout.isAsleep('a')).toBe(true);
    expect(layout.maxSpeed).toBe(0);
    layout.addFile('a/new/file.ts');
    expect(layout.isAsleep('a')).toBe(false);
    layout.tick();
    expect(layout.directoryPositions().some(Number.isNaN)).toBe(false);
  });

  it('reports bounds that contain every directory disc, and subtree bounds inside them', () => {
    const layout = settled(['a/x.ts', 'a/b/y.ts', 'c/z.ts'], 100);
    const all = layout.bounds();
    const sub = layout.bounds('a');
    expect(sub.minX).toBeGreaterThanOrEqual(all.minX);
    expect(sub.maxX).toBeLessThanOrEqual(all.maxX);
    expect(sub.minY).toBeGreaterThanOrEqual(all.minY);
    expect(sub.maxY).toBeLessThanOrEqual(all.maxY);
    expect(layout.edges().length).toBe(2 * (layout.directoryCount - 1));
  });
});
