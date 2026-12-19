import { History, X } from 'lucide-react';
import { ActivityFeed } from '../activityFeed/ActivityFeed';
import { FeedBoundary } from '../activityFeed/FeedBoundary';

/** The right column's activity panel: the /activity Feed (PAN-6732) under its own heading and close button. */
export function SessionFeedSidebar({ selectedProjectKey, onClose }: { selectedProjectKey: string | null; onClose: () => void }) {
  return (
    <div role="region" aria-label="Activity feed" className="flex h-full min-h-0 w-full flex-col bg-background">
      <header className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <History className="h-4 w-4" aria-hidden="true" />
          Activity Feed
        </div>
        <button
          type="button"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          aria-label="Close activity feed"
          onClick={onClose}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-6 pt-3">
        <FeedBoundary><ActivityFeed selectedProjectKey={selectedProjectKey} /></FeedBoundary>
      </div>
    </div>
  );
}
