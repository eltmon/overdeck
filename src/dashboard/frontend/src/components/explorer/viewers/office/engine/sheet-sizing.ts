// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/files/office/sheet-sizing.ts @ 2d8a843e6b
/** Excel's widest column, in characters of the workbook's standard font. */
export const widestColumn = 255;
/** Excel's highest row, 409.5 points, in the renderer's CSS pixels. */
export const maximumRowHeight = (409.5 * 4) / 3;
/** The smallest column or row, in the renderer's CSS pixels. */
export const minimumTrackSize = 16;
