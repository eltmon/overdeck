import type { FeedEntryRow, FeedSystemRow } from '@overdeck/contracts';
import { openPath } from '../home/advanced/homeLinks';
import { FeedLink, FeedRow, StageBadge, TimelineLine, TimelineList } from './FeedRow';
import { clockTime, linkLabel, splitMessage, systemLink, systemText } from './feedText';

/** What an Activity row adds to its one-line summary. */
export function EntryDetail({ entry }: { entry: FeedEntryRow }) {
  return (
    <div className="border-t border-dashed border-border pt-2 text-body-foreground">
      {entry.details && <p className="max-w-[72ch] whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.details}</p>}
      <p className={entry.details ? 'pt-1 text-muted-foreground' : 'text-muted-foreground'}>
        {entry.since === entry.at
          ? `Reported at ${clockTime(entry.at)} by ${entry.source}.`
          : `Started at ${clockTime(entry.since)}, last updated at ${clockTime(entry.at)}. Each update is in Diagnostics.`}
      </p>
    </div>
  );
}

/** FR-10: system news. Restarts and tool updates are one row a day. */
export function SystemFeedRow({ row, now }: { row: FeedSystemRow; now: Date }) {
  const { title, rest } = systemText(row, now);
  const [newest] = row.items;
  const link = systemLink(row);
  return (
    <FeedRow
      testId="feed-system-row"
      title={title}
      badge={newest?.level === 'error' ? <StageBadge stage="failed" /> : undefined}
      at={row.at}
      now={now}
      summary={rest || undefined}
    >
      {row.items.length === 1 && newest ? <EntryDetail entry={newest} /> : (
        <TimelineList>
          {row.items.map((item) => (
            <TimelineLine key={item.key} at={item.at} now={now} onClick={item.link ? () => openPath(item.link!) : undefined}>
              {splitMessage(item.message).title}
            </TimelineLine>
          ))}
        </TimelineList>
      )}
      <p className="pt-2"><FeedLink onClick={() => openPath(link)}>{linkLabel(link)}</FeedLink></p>
    </FeedRow>
  );
}
