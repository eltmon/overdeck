import { Fragment } from 'react';
import { FEED_STAGE_META, type FeedTrailStep } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { FeedLink, TimelineLine, TimelineList } from './FeedRow';
import { linkLabel, timelineTime } from './feedText';
import { openPath } from '../home/advanced/homeLinks';
import { useIssueTimeline, type TimelineEntry } from './useIssueTimeline';

const MAX_LINES = 12;
const MAX_AGENT_NOTES = 3;

/** The newest lines, with at most a few agent notes so that they never push out the stage facts. */
function newestLines(entries: readonly TimelineEntry[]): TimelineEntry[] {
  let notes = 0;
  return entries.filter((entry) => entry.kind !== 'agent-status' || ++notes <= MAX_AGENT_NOTES).slice(0, MAX_LINES);
}

function StageTrail({ trail, now }: { trail: readonly FeedTrailStep[]; now: Date }) {
  return (
    <p data-testid="stage-trail" className="mb-2 flex flex-wrap items-center gap-y-0.5 text-muted-foreground">
      {trail.map((step, index) => (
        <Fragment key={`${step.stage}:${step.at}`}>
          {index > 0 && <span aria-hidden="true" className="mx-1.5 text-faint-foreground">→</span>}
          <span className={index === trail.length - 1 ? 'text-body-foreground' : undefined}>
            {FEED_STAGE_META[step.stage].label}{' '}
            <time dateTime={step.at} className="font-mono-ui text-[11px]">{timelineTime(step.at, now)}</time>
          </span>
        </Fragment>
      ))}
    </p>
  );
}

/** FR-6: the stage trail, the issue's history newest first, and the way to the issue. */
export function IssueTimeline({ issueId, now, link }: { issueId: string; now: Date; link?: string | null }) {
  const openIssue = useDashboardStore((state) => state.openIssue);
  const { status, entries, trail, retry } = useIssueTimeline(issueId);
  const lines = newestLines(entries);
  return (
    <div data-testid="issue-timeline">
      {trail.length > 0 && <StageTrail trail={trail} now={now} />}
      {lines.length > 0 && (
        <TimelineList>
          {lines.map((entry) => (
            <TimelineLine
              key={entry.id}
              at={entry.at}
              now={now}
              quiet={entry.kind === 'agent-status' || (entry.kind === 'activity' && entry.level !== 'error' && entry.level !== 'warn')}
              onClick={entry.link ? () => openPath(entry.link!) : undefined}
            >
              {entry.text}
            </TimelineLine>
          ))}
        </TimelineList>
      )}
      {status === 'loading' && <p className="pt-2 text-muted-foreground">Loading the timeline…</p>}
      {status === 'error' && (
        <p role="alert" className="pt-2 text-muted-foreground">
          The timeline could not be loaded. <FeedLink onClick={retry}>Try again</FeedLink>
        </p>
      )}
      {status === 'ready' && lines.length === 0 && <p className="pt-2 text-muted-foreground">Nothing was recorded for this issue in the last 7 days.</p>}
      <p className="flex flex-wrap gap-x-3.5 gap-y-1 pt-2">
        <FeedLink onClick={() => openIssue(issueId)}>Open issue</FeedLink>
        <FeedLink onClick={() => openIssue(issueId, 'activity')}>Full timeline</FeedLink>
        {link && <FeedLink onClick={() => openPath(link)}>{linkLabel(link)}</FeedLink>}
      </p>
    </div>
  );
}
