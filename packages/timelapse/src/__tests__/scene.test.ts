import { describe, expect, it } from 'vitest';
import { Layout } from '../core/layout.js';
import { Scene } from '../core/scene.js';
import type { TimelapseEvent } from '../core/schema.js';
import { DEFAULT_THEME } from '../core/theme.js';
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
