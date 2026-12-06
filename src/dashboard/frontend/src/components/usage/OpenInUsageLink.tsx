/** "Open in Usage ›" (PAN-6056 FR-17): an issue's cost surfaces link into the Usage page's issue breakdown with the issue focused. */
import { ChevronRight } from 'lucide-react';

import { navigateToUsage } from './navigateToUsage';

/** Project home's "Spend this week" → the project breakdown for 7 days, focused on the project by its issue prefix. */
export function projectSpendUsageQuery(prefix: string | null): string {
  return `metric=cost&period=7d&breakdown=project${prefix ? `&focus=${encodeURIComponent(prefix)}` : ''}`;
}

export function usageIssueQuery(issueId: string): string {
  return `metric=cost&period=90d&breakdown=issue&focus=${encodeURIComponent(issueId.toUpperCase())}`;
}

export function OpenInUsageLink({ issueId, onNavigate, className = '' }: { issueId: string; onNavigate?: () => void; className?: string }) {
  return (
    <button
      type="button"
      data-testid="open-in-usage"
      className={`inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground ${className}`}
      onClick={() => {
        onNavigate?.();
        navigateToUsage(usageIssueQuery(issueId));
      }}
    >
      Open in Usage <ChevronRight className="h-3 w-3" aria-hidden />
    </button>
  );
}
