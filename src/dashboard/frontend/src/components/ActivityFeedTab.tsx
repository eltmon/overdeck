/**
 * ActivityFeedTab — the Feed segment of /activity (PAN-6732): the shared ActivityFeed in a centered
 * column. ActivityPanel's header names the view.
 */
import { ActivityFeed } from './activityFeed/ActivityFeed';
import { FeedBoundary } from './activityFeed/FeedBoundary';

export function ActivityFeedTab({ selectedProjectKey }: { selectedProjectKey: string | null }) {
  return (
    <div className="h-full overflow-y-auto" data-testid="activity-feed-tab">
      <div className="mx-auto w-full max-w-[880px] px-2.5 pb-16 pt-3 sm:px-5">
        <FeedBoundary><ActivityFeed selectedProjectKey={selectedProjectKey} /></FeedBoundary>
      </div>
    </div>
  );
}
