/**
 * IssueTimes — how long an issue is open and what took the time (PAN-7616): one
 * sentence and the bar of steps, and with `table` the numbers of each step. The
 * hover card shows it without the table, the issue page and the phone with it.
 */
import { useState } from 'react';
import type { IssueStep } from '@overdeck/contracts';
import { stepRows, stepsSentence, TIMES_NOT_KEPT } from '../../lib/issueTimes';
import { IssueTimesBar } from './IssueTimesBar';
import { IssueTimesTable } from './IssueTimesTable';
import type { IssueTimesModel } from './useIssueTimes';

export function IssueTimes({ model, table = false }: { model: IssueTimesModel; table?: boolean }) {
  const [pointed, setPointed] = useState<IssueStep | null>(null);
  const { derived, now, closed, time } = model;
  const open = `${model.open.charAt(0).toUpperCase()}${model.open.slice(1)}.`;
  const times = derived?.times && derived.times.spans.length > 0 ? derived.times : undefined;
  const rows = times ? stepRows(times, closed, now) : [];
  const steps = times ? stepsSentence(rows) : closed ? TIMES_NOT_KEPT : time ? 'The times of its steps are not known.' : null;
  return (
    <div data-testid="issue-times" className="space-y-[8px]">
      <p data-testid="issue-times-summary" className="text-[12px] leading-snug text-muted-foreground">{steps ? `${open} ${steps}` : open}</p>
      {times && <IssueTimesBar times={times} rows={rows} now={now} live={derived?.agentLive === true} pointed={pointed} />}
      {times && table && <IssueTimesTable rows={rows} onPoint={setPointed} />}
    </div>
  );
}
