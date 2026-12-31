/**
 * PAN-6143 (WI-5, FR-6..FR-10, FR-18) — the Loop page's Issues column: every
 * open issue in Needs you, In progress, Todo and Backlog (D-3), with Start on
 * Todo and Backlog rows. Todo and Backlog are truncated with "Show <n> more";
 * Backlog has a text filter. Limits and the filter are component state only.
 */
import { type IssueStateGaps, needsYouCount, NO_ISSUE_STATE_GAPS } from '../../lib/needsYouPush';
import { useState } from 'react';
import { isEpicIssue } from '../../lib/epicIssue';
import { PLAN_AND_START } from '../../lib/issueStateWords';
import type { LoopIssueGroup, LoopIssueRow } from '../../lib/loop/groups';
import { RowButton } from '../home/sheet/RowButton';
import type { RowTone } from '../home/sheet/HomeRow';
import { useAddProjectDialog } from '../project/new/addProjectDialogStore';
import { IssueNameLink } from '../issue-link/IssueOpener';
import { Kc } from '../shared/Kc';
import { LoopColumn, LoopEmpty, LoopGroupBar, LoopRow, LoopShowMore } from './LoopColumn';
import { TicketsBeingRead } from '../tickets-being-read/TicketsBeingRead';
import { ticketsBeingReadWords, useTicketsBeingRead } from '../tickets-being-read/useTicketsBeingRead';

export const TODO_LIMIT = 10;
export const TODO_STEP = 25;
export const BACKLOG_LIMIT = 50;
export const BACKLOG_STEP = 50;

const GROUPS: readonly { group: LoopIssueGroup; label: string; sub: string }[] = [
  { group: 'needs', label: 'Needs you', sub: 'answer in the queue' },
  { group: 'progress', label: 'In progress', sub: 'an agent is on it' },
  { group: 'todo', label: 'Todo', sub: 'planned or marked ready' },
  { group: 'backlog', label: 'Backlog', sub: 'most important first' },
];

export interface LoopIssuesColumnProps {
  groups: Record<LoopIssueGroup, LoopIssueRow[]>;
  /** PAN-7255: projects whose issues may be missing from the Needs you group. */
  gaps?: IssueStateGaps;
  focused: boolean;
  selectedKey: string | null;
  onSelect(key: string): void;
  onOpen(issueId: string): void;
  onStart(row: LoopIssueRow): void;
  onAnswer(queueKey: string): void;
  onGotoPr(issueId: string): void;
  starting: string | null;
}

/** The row's dot (WI-5) and its state word's color. */
function toneOf(row: LoopIssueRow): { dot: RowTone; word?: string } {
  if (row.group === 'needs') return { dot: 'needs-you', word: 'font-medium text-state-needs-you' };
  if (row.group === 'progress') {
    const stuck = row.derivation.agentStuck || row.derivation.reviewStuck;
    return stuck ? { dot: 'stuck', word: 'font-medium text-state-stuck' } : { dot: 'live', word: 'text-state-live' };
  }
  return { dot: 'waiting' };
}

function matchesFilter(row: LoopIssueRow, needle: string): boolean {
  const { issue } = row.derivation;
  return issue.identifier.toLowerCase().includes(needle)
    || issue.title.toLowerCase().includes(needle)
    || (issue.labels ?? []).some((label) => label.toLowerCase().includes(needle));
}

/** On two lines in a narrow column, so that the title beside it can still be read. */
const PLAN_LABEL = (
  <span className="w-14 whitespace-normal text-left leading-[13px] @[361px]/loop-col:w-auto @[361px]/loop-col:whitespace-nowrap">{PLAN_AND_START}</span>
);

export function LoopIssuesColumn({ groups, gaps = NO_ISSUE_STATE_GAPS, focused, selectedKey, onSelect, onOpen, onStart, onAnswer, onGotoPr, starting }: LoopIssuesColumnProps) {
  const reading = ticketsBeingReadWords(useTicketsBeingRead());
  const [todoLimit, setTodoLimit] = useState(TODO_LIMIT);
  const [backlogLimit, setBacklogLimit] = useState(BACKLOG_LIMIT);
  const [filter, setFilter] = useState('');

  const total = groups.needs.length + groups.progress.length + groups.todo.length + groups.backlog.length;
  const needle = filter.trim().toLowerCase();
  const backlog = needle ? groups.backlog.filter((row) => matchesFilter(row, needle)) : groups.backlog;

  const renderRow = (row: LoopIssueRow) => {
    const { issue, display, prUrl, stuckReason } = row.derivation;
    const second = row.ask ?? stuckReason;
    const id = issue.identifier;
    const tone = toneOf(row);
    let actions = null;
    if (row.group === 'needs') {
      const queueKey = row.queueKey;
      if (queueKey) actions = <RowButton onClick={() => onAnswer(queueKey)}>Answer<Kc>→</Kc></RowButton>;
    } else if (row.group === 'progress') {
      if (prUrl) actions = <RowButton variant="quiet" onClick={() => onGotoPr(id)}>PR</RowButton>;
    } else if (!isEpicIssue(issue.title, issue.labels)) {
      actions = (
        <RowButton testId="loop-start" onClick={() => onStart(row)} disabled={starting !== null}>
          {starting === id ? 'Starting…' : <>{row.derivation.planned ? 'Start' : PLAN_LABEL}<Kc>S</Kc></>}
        </RowButton>
      );
    }
    return (
      <LoopRow
        key={id}
        testId="loop-issue-row"
        rowKey={id}
        data={{ 'data-issue': id, 'data-group': row.group }}
        selected={selectedKey === id}
        onSelect={onSelect}
        tone={tone.dot}
        kind={(
          <>
            <IssueNameLink issueId={id} className="font-mono-ui text-[11px] text-body-foreground" />
            {row.projectKey ? <span>{row.projectKey}</span> : null}
            <span aria-hidden>·</span>
            <span className={tone.word}>{display.title}</span>
            {second ? <span className="text-body-foreground">{second}</span> : null}
          </>
        )}
        title={issue.title}
        onOpen={() => onOpen(id)}
        peekIssueId={id}
        actions={actions}
      />
    );
  };

  return (
    <LoopColumn
      index={0}
      title="Issues"
      count={total}
      focused={focused}
      sub={<>From GitHub and Linear. Pick one and press <Kc>S</Kc> to start it. <TicketsBeingRead /></>}
    >
      {total === 0 && reading !== null ? <LoopEmpty title="Nothing here yet" detail={`${reading}.`} /> : total === 0 ? (
        <LoopEmpty title="No issues yet" detail="Add a project with GitHub or Linear issues, or file one from a conversation.">
          <RowButton variant="primary" onClick={() => useAddProjectDialog.getState().show('new')}>Add a project</RowButton>
          <RowButton onClick={() => useAddProjectDialog.getState().show('clone')}>Clone from GitHub</RowButton>
        </LoopEmpty>
      ) : (
        GROUPS.map(({ group, label, sub }) => {
          const rows = group === 'backlog' ? backlog : groups[group];
          const limit = group === 'todo' ? todoLimit : group === 'backlog' ? backlogLimit : rows.length;
          return (
            <div key={group} data-testid={`loop-issue-group-${group}`}>
              <LoopGroupBar label={label} count={group === 'needs' ? needsYouCount(groups.needs.length, gaps) : groups[group].length} sub={sub} />
              {group === 'backlog' && groups.backlog.length > 0 ? (
                <label className="mx-3.5 my-2 flex h-7 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-muted-foreground">
                  <span aria-hidden>⌕</span>
                  <input
                    aria-label="Filter the backlog"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.blur(); }}
                    placeholder="Filter the backlog by title, ID or label"
                    className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
                  />
                </label>
              ) : null}
              {rows.slice(0, limit).map(renderRow)}
              {group === 'todo' ? (
                <LoopShowMore remaining={rows.length - limit} step={TODO_STEP} onMore={() => setTodoLimit(limit + TODO_STEP)} />
              ) : null}
              {group === 'backlog' ? (
                <LoopShowMore remaining={rows.length - limit} step={BACKLOG_STEP} onMore={() => setBacklogLimit(limit + BACKLOG_STEP)} />
              ) : null}
            </div>
          );
        })
      )}
    </LoopColumn>
  );
}
