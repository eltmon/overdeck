/** PAN-8035: what the bar of Work filters, in words, for the line "Filtered by …" below the header. */
import type { WorkFilters } from './workFilters';
import { WORK_GROUP_TITLES } from './workIssues';

/** "Only Building, blocked"; `null` when the bar hides nothing. */
export function workFilterWords(filters: WorkFilters): string | null {
  if (filters.show === 'canceled') return 'Only canceled issues';
  if (filters.show === 'flywheel') return 'Only what the Flywheel works on';
  const words = [
    filters.phase && WORK_GROUP_TITLES[filters.phase],
    filters.blocked && 'blocked',
    filters.noPr && 'not ready to merge',
    filters.ready && 'ready to start',
  ].filter(Boolean);
  return words.length > 0 ? `Only ${words.join(', ')}` : null;
}
