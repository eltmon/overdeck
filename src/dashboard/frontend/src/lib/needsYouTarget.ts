/** Whether `target` parses as a URL; a Flywheel row's text can end in a malformed `<…>` (PAN-5684 review). */
export function isParsableNeedsYouTarget(target: string): boolean {
  try {
    new URL(target);
    return true;
  } catch {
    return false;
  }
}

/** PAN-5684: a Flywheel needs-you target always opens in a new tab (D4). A target that fails to parse is a no-op — callers check `isParsableNeedsYouTarget` first so they fall back to the issue or Flywheel page instead. */
export function openNeedsYouTarget(target: string): void {
  if (!isParsableNeedsYouTarget(target)) return;
  window.open(target, '_blank', 'noopener,noreferrer');
}

/** `Open <hostname>`, or `Open link` when the target does not parse (D8). */
export function targetHostLabel(target: string): string {
  try {
    const host = new URL(target).hostname;
    return host ? `Open ${host}` : 'Open link';
  } catch {
    return 'Open link';
  }
}
