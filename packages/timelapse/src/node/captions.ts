/**
 * Milestones for a timelapse, read from a captions file or a JSON file.
 *
 * Captions format (the one gource-captions.txt uses): one milestone per line,
 * `<epoch-seconds>|<label>`. Blank lines and lines starting with `#` are skipped.
 */

import { readFile } from 'node:fs/promises';
import type { Milestone } from '../core/schema.js';

export function parseCaptions(text: string): Milestone[] {
  const milestones: Milestone[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '' || line.startsWith('#')) continue;
    const bar = line.indexOf('|');
    const timeText = bar === -1 ? '' : line.slice(0, bar).trim();
    const t = Number(timeText);
    if (bar === -1 || timeText === '' || !Number.isFinite(t) || t < 0) {
      throw new Error(`captions line ${i + 1}: expected "<epoch-seconds>|<label>", got ${JSON.stringify(line)}`);
    }
    milestones.push({ t, label: line.slice(bar + 1).trim() });
  }
  return milestones;
}

/** Reads milestones from `file`: a `.json` file holds a `Milestone[]`; any other file is a captions file. */
export async function loadMilestones(file: string): Promise<Milestone[]> {
  const text = await readFile(file, 'utf8');
  if (!file.toLowerCase().endsWith('.json')) return parseCaptions(text);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`${file}: expected a JSON array of milestones`);
  return parsed as Milestone[];
}
