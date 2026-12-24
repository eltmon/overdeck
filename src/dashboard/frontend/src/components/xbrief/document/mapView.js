import { boxesPerRow } from '../dagRows.ts';

/** How the dependency map is shown: its zoom, and its direction, which this browser remembers. */
/** The font size of the map's smallest text at 100%, and the smallest size Fit may show it at, in px. */
export const SUBTITLE = 11;
const MIN_TEXT = 11;
/** Fit grows a small map up to the largest zoom choice. */
const MAX_FIT = 1.35;

/**
 * The Fit zoom from top to bottom, where the map always fits the width: the
 * largest zoom that shows the whole map without wrapping a step more, else 100%.
 * `heightOf(width)` is the map's height at 100% in that width, `widest` its most items in one step.
 */
export function fitRows(heightOf, widest, box) {
  const perRow = Math.min(widest, boxesPerRow(box.width));
  for (let percent = MAX_FIT * 100; percent > 100; percent -= 5) {
    const width = box.width / (percent / 100);
    if (boxesPerRow(width) >= perRow && heightOf(width) * (percent / 100) <= box.height) return percent / 100;
  }
  return 1;
}

/** The Fit zoom from left to right: the whole map when its text stays readable, else the smallest readable size. */
export function fitScale(map, box) {
  const whole = Math.min(box.width / map.width, box.height / map.height);
  return Math.min(MAX_FIT, Math.max(MIN_TEXT / SUBTITLE, whole));
}

const DIRECTION_KEY = 'overdeck.xbrief.mapDirection';

/** `right` only when the user chose it here before, else `down`. */
export function readDirection() {
  try {
    return localStorage.getItem(DIRECTION_KEY) === 'right' ? 'right' : 'down';
  } catch {
    return 'down';
  }
}

export function saveDirection(direction) {
  try {
    localStorage.setItem(DIRECTION_KEY, direction);
  } catch {
    // Storage is off or full: the choice holds until the viewer closes.
  }
}
