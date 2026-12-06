/** Whether `target` parses as a URL; a Flywheel row's text can end in a malformed `<…>` (PAN-5684 review). */
export function isParsableNeedsYouTarget(target: string): boolean {
  try {
    new URL(target);
    return true;
  } catch {
    return false;
  }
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
