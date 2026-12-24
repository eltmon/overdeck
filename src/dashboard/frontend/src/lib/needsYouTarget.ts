export { isParsableNeedsYouTarget } from '@overdeck/contracts';

/** `Open <hostname>`, or `Open link` when the target does not parse (D8). */
export function targetHostLabel(target: string): string {
  try {
    const host = new URL(target).hostname;
    return host ? `Open ${host}` : 'Open link';
  } catch {
    return 'Open link';
  }
}
