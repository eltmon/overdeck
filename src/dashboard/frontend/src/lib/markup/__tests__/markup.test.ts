import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  canRedo,
  canUndo,
  commitShape,
  createMarkupDocument,
  MARKUP_COLORS,
  redoShape,
  undoShape,
  type ArrowShape,
  type MarkupShape,
} from '../markup-drawing-model';
import { composeMarkupDataUrl, MARKUP_DOWNSCALE_STEPS } from '../markup-screenshot-compose';
import { topmostShapeAt } from '../markup-shape-hit-test';

// PAN-6040 (WI-21): Orca's markup model and composer, ported for Draw mode (FR-11).

const arrow = (id: string): ArrowShape => ({ id, kind: 'arrow', color: MARKUP_COLORS[0], from: { x: 0, y: 0 }, to: { x: 100, y: 0 }, width: 4 });
const rect = (id: string): MarkupShape => ({ id, kind: 'rect', color: MARKUP_COLORS[1], from: { x: 10, y: 10 }, to: { x: 50, y: 40 }, width: 2 } as MarkupShape);

describe('markup drawing model', () => {
  it('undo after two shapes leaves one; redo restores it', () => {
    let doc = commitShape(commitShape(createMarkupDocument(), arrow('a')), rect('b'));
    expect(doc.shapes.map((shape) => shape.id)).toEqual(['a', 'b']);
    doc = undoShape(doc);
    expect(doc.shapes.map((shape) => shape.id)).toEqual(['a']);
    expect(canRedo(doc)).toBe(true);
    doc = redoShape(doc);
    expect(doc.shapes.map((shape) => shape.id)).toEqual(['a', 'b']);
    expect(canUndo(doc)).toBe(true);
    expect(canRedo(doc)).toBe(false);
  });

  it('offers the seven markup colors', () => {
    expect(MARKUP_COLORS).toHaveLength(7);
  });
});

describe('markup hit-testing', () => {
  const noText = () => null;

  it('hits an arrow 3 px off its line and misses it 30 px off', () => {
    const shapes = [arrow('a')];
    expect(topmostShapeAt(shapes, { x: 50, y: 3 }, noText)?.id).toBe('a');
    expect(topmostShapeAt(shapes, { x: 50, y: 30 }, noText)).toBeUndefined();
  });
});

describe('markup composition', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('steps a 5000×5000 base down the scale list until it fits, as PNG only', async () => {
    const mimeTypes: Array<string | undefined> = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ({ drawImage: () => undefined }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      callback: BlobCallback,
      type?: string,
    ) {
      mimeTypes.push(type);
      // One byte per ten pixels: 2.5 MB at full size.
      callback(new Blob([new Uint8Array(Math.round((this.width * this.height) / 10))], { type: 'image/png' }));
    });

    const result = await composeMarkupDataUrl({
      image: document.createElement('canvas'),
      displayCssWidth: 5000,
      displayCssHeight: 5000,
      outputScale: 1,
      shapes: [],
      maxBytes: 1_000_000,
      maxPixels: 100_000_000,
    });

    expect(MARKUP_DOWNSCALE_STEPS).toEqual([1, 0.85, 0.7, 0.55, 0.4, 0.3]);
    // 1 → 2.5 MB, 0.85 → 1.8 MB, 0.7 → 1.2 MB, 0.55 → 0.76 MB fits.
    expect(mimeTypes).toEqual(['image/png', 'image/png', 'image/png', 'image/png']);
    expect(mimeTypes).not.toContain('image/jpeg');
    expect(result).toMatchObject({ mimeType: 'image/png', width: 2750, height: 2750 });
    expect(result.byteLength).toBeLessThanOrEqual(1_000_000);
    expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });
});
