/** PAN-5684: a Flywheel needs-you target always opens in a new tab (D4). */
export function openNeedsYouTarget(target: string): void {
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
