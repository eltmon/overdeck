/**
 * File colors and the legend.
 *
 * colorBy 'extension' (default) hashes each extension to a hue, unless the
 * theme overrides it. 'author' hashes the last author. Any other key hashes
 * the value `attributes[lastCommit][key]`. A file with no value gets the
 * theme's muted text color.
 */

import type { Attributes } from './schema.js';
import { hash32 } from './layout-physics.js';
import { parseColor, parseColorOr, type ThemeTokens } from './theme.js';

export type Rgb = [number, number, number];

export interface ColorableFile {
  path: string;
  lastAuthor?: string;
  lastCommit?: string;
}

export interface LegendEntry {
  label: string;
  /** CSS color. */
  color: string;
  count: number;
}

export const LEGEND_LIMIT = 12;
export const OTHER_LABEL = 'Other';
export const NONE_LABEL = 'None';

/** Lowercase text after the last "." of the basename, or "" when there is none. */
export function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase();
}

/** FNV-1a hash of the key, mod 360. */
export function hueFor(key: string): number {
  return hash32(key) % 360;
}

export function hslToRgb(hue: number, saturation: number, lightness: number): Rgb {
  const c = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const h = (((hue % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = lightness - c / 2;
  const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return [r + m, g + m, b + m];
}

function hueColor(key: string): Rgb {
  return hslToRgb(hueFor(key), 0.65, 0.6);
}

/** The category a file falls in for `colorBy`, or null when it has no value. */
export function colorKeyFor(file: ColorableFile, colorBy: string, attributes: Attributes | undefined): string | null {
  if (colorBy === 'extension') return extensionOf(file.path);
  if (colorBy === 'author') return file.lastAuthor ?? null;
  if (file.lastCommit === undefined) return null;
  if (!attributes || !Object.hasOwn(attributes, file.lastCommit)) return null;
  const row = attributes[file.lastCommit];
  if (!Object.hasOwn(row, colorBy)) return null;
  return row[colorBy] ?? null;
}

/** The color of a category key; null (no value) gets the muted text color. */
export function colorForKey(key: string | null, colorBy: string, theme: ThemeTokens): Rgb {
  if (key === null) {
    const [r, g, b] = parseColorOr(theme.mutedText, '#8a8a9a');
    return [r, g, b];
  }
  if (colorBy === 'extension') {
    // Own keys only: an extension such as "constructor" must not reach Object.prototype.
    const override = Object.hasOwn(theme.extensionColors, key) ? theme.extensionColors[key] : undefined;
    const parsed = override === undefined ? null : parseColor(override);
    if (parsed) return [parsed[0], parsed[1], parsed[2]];
  }
  return hueColor(key);
}

export function colorForFile(file: ColorableFile, colorBy: string, attributes: Attributes | undefined, theme: ThemeTokens): Rgb {
  return colorForKey(colorKeyFor(file, colorBy, attributes), colorBy, theme);
}

export function rgbToCss([r, g, b]: Rgb): string {
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

function keyLabel(key: string | null, colorBy: string): string {
  if (key === null) return NONE_LABEL;
  if (colorBy === 'extension') return key === '' ? '(no extension)' : `.${key}`;
  return key;
}

/**
 * Legend entries for the files, sorted by count (descending, then label), the
 * top LEGEND_LIMIT plus one "Other" entry that sums the rest.
 */
export function legendFor(files: Iterable<ColorableFile>, colorBy: string, attributes: Attributes | undefined, theme: ThemeTokens): LegendEntry[] {
  const counts = new Map<string | null, number>();
  for (const file of files) {
    const key = colorKeyFor(file, colorBy, attributes);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries = [...counts].map(([key, count]) => ({ label: keyLabel(key, colorBy), color: rgbToCss(colorForKey(key, colorBy, theme)), count }));
  entries.sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  if (entries.length <= LEGEND_LIMIT) return entries;
  const rest = entries.slice(LEGEND_LIMIT).reduce((sum, e) => sum + e.count, 0);
  return [...entries.slice(0, LEGEND_LIMIT), { label: OTHER_LABEL, color: rgbToCss(colorForKey(null, colorBy, theme)), count: rest }];
}
