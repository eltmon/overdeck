import type { FeedGroupRow, FeedIssueRow } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { FeedRow, StageBadge, TimelineLine, TimelineList } from './FeedRow';
import { groupTitle } from './feedText';
import { useIssueTitle } from './useIssueTitle';

function GroupMember({ row, now }: { row: FeedIssueRow; now: Date }) {
  const openIssue = useDashboardStore((state) => state.openIssue);
  const title = useIssueTitle(row.issueId, row.title);
  return (
    <TimelineLine at={row.at} now={now} onClick={() => openIssue(row.issueId)}>
      <span className="mr-2 font-mono-ui text-[11.5px] text-muted-foreground">{row.issueId}</span>
      {title}
    </TimelineLine>
  );
}

/** FR-5: several issues that entered a quiet stage together. Each member opens its issue. */
export function GroupFeedRow({ group, now }: { group: FeedGroupRow; now: Date }) {
  const shown = group.members.slice(0, 3);
  const more = group.members.length - shown.length;
  return (
    <FeedRow
      testId="feed-group-row"
      title={groupTitle(group)}
      badge={<StageBadge stage={group.stage} />}
      at={group.at}
      now={now}
      note={
        <span>
          {shown.map((member, index) => (
            <span key={member.issueId}>{index > 0 && ', '}<span className="font-mono-ui text-[11.5px]">{member.issueId}</span></span>
          ))}
          {more > 0 && ` and ${more} more`}
        </span>
      }
    >
      <TimelineList>
        {group.members.map((member) => <GroupMember key={member.key} row={member} now={now} />)}
      </TimelineList>
    </FeedRow>
  );
}
