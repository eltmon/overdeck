/**
 * IssueTimes — how long an issue is open and what took the time (PAN-7616): one
 * sentence and the bar of steps, and with `table` the numbers of each step. The
 * hover card shows it without the table, the issue page and the phone with it.
 * A row leaves out a time that nobody knows, so this says it and why (PAN-7647).
 */
import { useState } from 'react';
import type { IssueStep } from '@overdeck/contracts';
import { NOT_KNOWN, presentSpan, stateTime, stepRows, stepsSentence } from '../../lib/issueTimes';
import { IssueTimesBar } from './IssueTimesBar';
import { IssueTimesTable } from './IssueTimesTable';
import type { IssueTimesModel } from './useIssueTimes';

export function IssueTimes({ model, table = false }: { model: IssueTimesModel; table?: boolean }) {
  const [pointed, setPointed] = useState<IssueStep | null>(null);
  const { derived, now, closed } = model;
  const open = model.open === null
    ? model.hasRecord && `${closed ? 'Was open' : 'Open'}: ${NOT_KNOWN}.`
    : `${model.open.charAt(0).toUpperCase()}${model.open.slice(1)}.`;
  const times = derived?.times && derived.times.spans.length > 0 ? derived.times : undefined;
  const rows = times ? stepRows(times, closed, now) : [];
  const presentNotKnown = !closed && presentSpan(times)?.from === null;
  const steps = times ? stepsSentence(rows, presentNotKnown) : (closed || stateTime(derived, now)) && model.noSteps;
  // The present step, not the words: a card can say "Waiting: Fix login" of a planned issue. The table's own row says "not known".
  const present = presentNotKnown && (table
    ? 'Overdeck did not record when the present step began.'
    : `Time in the present step: ${NOT_KNOWN}. Overdeck did not record when it began.`);
  const summary = [open, present, steps].filter(Boolean).join(' ');
  return (
    <div data-testid="issue-times" className="space-y-[8px]">
      {summary && <p data-testid="issue-times-summary" className="text-[12px] leading-snug text-muted-foreground">{summary}</p>}
      {times && <IssueTimesBar times={times} rows={rows} now={now} live={derived?.agentLive === true} pointed={pointed} />}
      {times && table && <IssueTimesTable rows={rows} onPoint={setPointed} />}
    </div>
  );
}
