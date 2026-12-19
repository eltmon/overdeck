/**
 * ActivityPanel — the Activity page (PAN-6732). Feed shows what a person needs
 * to know; Diagnostics shows everything behind it:
 *
 *   Activity log   emitActivityEntry()     every audience, stored 7 days
 *   Domain events  emitActivityDetailed()  in memory, last 200
 *   Speech         emitActivityTts()
 *
 * Each Diagnostics tab reads the live store and, while it is the open tab,
 * polls its REST route for rows from before this page connected.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { forgetActivityFeedUrl, urlNamesActivityFeed } from '../lib/activityFeedRoute';
import { ActivityFeedTab } from './ActivityFeedTab';
import { ActivityLogTab } from './activityDiagnostics/ActivityLogTab';
import { DomainEventsTab } from './activityDiagnostics/DomainEventsTab';
import { SpeechTab } from './activityDiagnostics/SpeechTab';

type DiagnosticsStream = 'normal' | 'detailed' | 'tts';
type ActivityStream = 'feed' | DiagnosticsStream;

/**
 * The last view the operator picked (PAN-5293 F-D21). The values predate the
 * Feed / Diagnostics split and keep their names, so a stored choice opens the
 * same stream in its new place.
 */
export const ACTIVITY_STREAM_STORAGE_KEY = 'overdeck.ui.activityStream';

const DIAGNOSTICS_TABS: ReadonlyArray<{ stream: DiagnosticsStream; label: string }> = [
  { stream: 'normal', label: 'Activity log' },
  { stream: 'detailed', label: 'Domain events' },
  { stream: 'tts', label: 'Speech' },
];

function readStoredStream(): ActivityStream {
  try {
    const stored = localStorage.getItem(ACTIVITY_STREAM_STORAGE_KEY);
    return DIAGNOSTICS_TABS.find(({ stream }) => stream === stored)?.stream ?? 'feed';
  } catch {
    return 'feed';
  }
}

interface ActivityPanelProps {
  onClose: () => void;
  /** PAN-5293 F-D21: scopes the Feed. Diagnostics always covers every project. */
  selectedProjectKey?: string | null;
}

function ViewButton({ pressed, onClick, testId, children }: { pressed: boolean; onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      data-testid={testId}
      onClick={onClick}
      className={`flex-1 rounded px-3 py-[3px] text-[13px] ${
        pressed ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {children}
    </button>
  );
}

export function ActivityPanel({ onClose, selectedProjectKey = null }: ActivityPanelProps) {
  const [stored] = useState<ActivityStream>(readStoredStream);
  // A link to a decision names the Feed in the URL, which wins over the stored view.
  const [stream, setStream] = useState<ActivityStream>(() => (urlNamesActivityFeed() ? 'feed' : stored));
  useEffect(() => {
    const followUrl = () => { if (urlNamesActivityFeed()) setStream('feed'); };
    window.addEventListener('popstate', followUrl);
    return () => window.removeEventListener('popstate', followUrl);
  }, []);
  // Back on Diagnostics, the tab that was open there opens again.
  const [lastDiagnostics, setLastDiagnostics] = useState<DiagnosticsStream>(stored === 'feed' ? 'normal' : stored);
  const open = (next: ActivityStream) => {
    forgetActivityFeedUrl();
    setStream(next);
    if (next !== 'feed') setLastDiagnostics(next);
    try { localStorage.setItem(ACTIVITY_STREAM_STORAGE_KEY, next); } catch { /* storage unavailable */ }
  };

  return (
    <div className="@container flex h-full flex-col bg-background">
      <div className="mx-auto flex w-full max-w-[880px] shrink-0 flex-wrap items-center gap-2 px-2.5 pb-1 pt-3 @[561px]:gap-3 @[561px]:px-5 @[561px]:pt-5">
        <h1 className="mr-auto text-[17px] font-medium tracking-[-0.01em] text-foreground @[561px]:text-xl">Activity</h1>
        <div
          role="group"
          aria-label="Activity view"
          className="order-last flex w-full rounded-lg border border-border bg-card p-0.5 @[561px]:order-none @[561px]:w-auto"
        >
          <ViewButton testId="activity-stream-feed" pressed={stream === 'feed'} onClick={() => open('feed')}>Feed</ViewButton>
          <ViewButton testId="activity-stream-diagnostics" pressed={stream !== 'feed'} onClick={() => open(lastDiagnostics)}>Diagnostics</ViewButton>
        </div>
        <button type="button" onClick={onClose} aria-label="Close Activity" className="p-1 text-muted-foreground hover:text-foreground">
          <X className="h-4 w-4" />
        </button>
      </div>

      {stream === 'feed' ? (
        <div className="min-h-0 flex-1">
          <ActivityFeedTab selectedProjectKey={selectedProjectKey} />
        </div>
      ) : (
        <div data-testid="activity-diagnostics" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[880px] px-2.5 pb-16 pt-3 @[561px]:px-5">
            <div role="tablist" aria-label="Diagnostic streams" className="mb-3 flex gap-0.5 border-b border-border">
              {DIAGNOSTICS_TABS.map((tab) => (
                <button
                  key={tab.stream}
                  type="button"
                  role="tab"
                  aria-selected={stream === tab.stream}
                  data-testid={`activity-stream-${tab.stream}`}
                  onClick={() => open(tab.stream)}
                  className={`-mb-px border-b-2 px-2.5 py-1.5 text-[13px] ${
                    stream === tab.stream ? 'border-foreground text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            {stream === 'normal' && <ActivityLogTab />}
            {stream === 'detailed' && <DomainEventsTab />}
            {stream === 'tts' && <SpeechTab />}
          </div>
        </div>
      )}
    </div>
  );
}
