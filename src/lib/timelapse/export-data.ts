/**
 * The timelapse export sanitizer (PAN-6669 D15; moved here by PAN-6708 D15):
 * what leaves the dashboard as a standalone HTML page or a Shared Sessions
 * timelapse share. It drops the attribute keys that only drive dashboard
 * click-through (`sessionId`, `conversation`) and every track point `href`,
 * which would be dead links outside the dashboard. Both callers import this
 * one function, so a share sends exactly what the HTML export embeds.
 */
import type { PackedTimelapseData } from '@overdeck/timelapse';

/** Attribute keys that only drive dashboard click-through. */
const HIDDEN_ATTRIBUTE_KEYS = ['sessionId', 'conversation'];

/** A copy of `data` without the hidden attribute keys and without track links. */
export function exportableData(data: PackedTimelapseData): PackedTimelapseData {
  const copy: PackedTimelapseData = { ...data };
  if (data.attributes) {
    copy.attributes = Object.fromEntries(
      Object.entries(data.attributes).map(([sha, values]) => [
        sha,
        Object.fromEntries(Object.entries(values).filter(([key]) => !HIDDEN_ATTRIBUTE_KEYS.includes(key))),
      ]),
    );
  }
  if (data.tracks) {
    copy.tracks = data.tracks.map((track) => ({
      ...track,
      points: track.points.map(({ href: _href, ...point }) => point),
    }));
  }
  return copy;
}
