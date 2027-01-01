/**
 * Parse a cockpit deep-link `/command-deck/<project>/<issue>` into its parts, or
 * null when the path is not a cockpit route. Lets a reload/bookmark/back-button
 * restore the exact issue cockpit tab (panes are otherwise localStorage-only).
 */
export function getCockpitRouteFromPath(path = window.location.pathname): { project: string; issue: string } | null {
  const m = path.match(/^\/command-deck\/([^/]+)\/([^/]+)$/);
  if (!m) return null;
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  return { project: dec(m[1] ?? ''), issue: dec(m[2] ?? '') };
}
