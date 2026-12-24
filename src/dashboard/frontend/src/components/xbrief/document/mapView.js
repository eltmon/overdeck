/** How the dependency map is shown: its direction, which this browser remembers. */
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
