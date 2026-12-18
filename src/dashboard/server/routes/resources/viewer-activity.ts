/**
 * PAN-6438: when someone last read GET /api/resources. A leaf: the snapshot
 * service and the disk breakdown collector both import it, so neither has to
 * import the other.
 */
let lastViewerAtMs: number | null = null;

/** Record a viewer now. Returns the previous viewer time (null = never). */
export function markResourcesViewerActive(nowMs = Date.now()): number | null {
  const previous = lastViewerAtMs;
  lastViewerAtMs = nowMs;
  return previous;
}

/** True while the last viewer is younger than `ttlMs`. */
export function isResourcesViewerActive(ttlMs: number, nowMs = Date.now()): boolean {
  return lastViewerAtMs !== null && nowMs - lastViewerAtMs < ttlMs;
}

export function resetResourcesViewerActivityForTests(): void {
  lastViewerAtMs = null;
}
