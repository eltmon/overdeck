/** How the dependency map is shown: its zoom, and its direction, which this browser remembers. */
/** The font size of the map's smallest text at 100%, and the smallest size Fit may show it at, in px. */
export const SUBTITLE = 11;
const MIN_TEXT = 11;
/** Fit grows a small map up to the largest zoom choice. */
const MAX_FIT = 1.35;

/** The Fit zoom: the whole map when its text stays readable, else the smallest readable size. */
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
