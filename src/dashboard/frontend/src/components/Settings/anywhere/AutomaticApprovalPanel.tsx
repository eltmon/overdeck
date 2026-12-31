/**
 * Settings → Anywhere → Automatic approval (PAN-8246 WI-6): the people whose messages go on by themselves after a
 * countdown. A person is switched on at one of their messages in "To approve"; here the owner changes the seconds,
 * removes a person, or pauses all of them. Names are third-party text and render as React text only.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AUTOMATIC_SECONDS, settingsPlaceLabel, type ToApprovePerson } from '@overdeck/contracts';

import { automaticSecondsOf, changePeople, SERVICE_LABELS, useToApprove, type PeopleChange } from '../../../lib/toApprove';
import { TO_APPROVE_QUERY_KEY } from '../../../lib/watchedFeedKeys';
import { RowButton } from '../../home/sheet/RowButton';
import { settingsPlaceProps } from '../settingsPlace';

const DAY = { year: 'numeric', month: 'short', day: 'numeric' } as const;

function PersonRow({ person, busy, onChange }: { person: ToApprovePerson; busy: boolean; onChange(change: PeopleChange): void }) {
  const { id, service, writerId, writerName, seconds, since } = person;
  const [typed, setTyped] = useState(String(seconds));
  const name = writerName ?? writerId;
  const wanted = automaticSecondsOf(typed);
  return (
    <li data-testid="automatic-person" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg px-4 py-2">
      <div className="min-w-0">
        <p className="break-words text-sm text-foreground">{name} <span className="text-xs text-muted-foreground">· {SERVICE_LABELS[service]}</span></p>
        <p className="break-words text-xs text-muted-foreground">
          <span className="break-all font-mono-ui">{writerId}</span>
          {' · Switched on '}
          <time dateTime={since}>{new Date(since).toLocaleDateString(undefined, DAY)}</time>
        </p>
      </div>
      <form
        className="flex items-center gap-2 max-sm:[&_button]:min-h-touch"
        onSubmit={(event) => {
          event.preventDefault();
          if (wanted !== null && wanted !== seconds) onChange({ id, seconds: wanted });
        }}
      >
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="number"
            inputMode="numeric"
            aria-label={`Seconds before a message of ${name} goes on`}
            aria-invalid={wanted === null}
            min={AUTOMATIC_SECONDS.min}
            max={AUTOMATIC_SECONDS.max}
            step={1}
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            className="w-20 rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-sm:min-h-touch max-sm:text-base"
          />
          seconds
        </label>
        <RowButton label={`Save the seconds for ${name}`} disabled={busy || wanted === null || wanted === seconds} onClick={() => wanted !== null && onChange({ id, seconds: wanted })}>Save</RowButton>
        <RowButton variant="quiet" label={`Remove ${name}`} disabled={busy} onClick={() => onChange({ id, remove: true })}>Remove</RowButton>
      </form>
    </li>
  );
}

export function AutomaticApprovalPanel() {
  const queryClient = useQueryClient();
  const { feed, loaded, query } = useToApprove();
  const [isBusy, setIsBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { people, paused = false } = feed;

  const change = async (wanted: PeopleChange) => {
    setIsBusy(true);
    const result = await changePeople(wanted);
    setProblem(result.ok ? null : result.problem);
    await queryClient.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY });
    setIsBusy(false);
  };

  const text = 'px-4 py-3 text-xs text-muted-foreground';
  return (
    <div {...settingsPlaceProps('anywhere-automatic-approval')} data-component="anywhere-automatic-approval-panel" className="scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('anywhere-automatic-approval')}</h3>
        {people !== undefined && (people.length > 0 || paused) && (
          <RowButton disabled={isBusy} onClick={() => void change({ paused: !paused })}>{paused ? 'Resume' : 'Pause all'}</RowButton>
        )}
      </div>
      <p className="px-4 pb-1 text-xs text-muted-foreground">
        Messages of these people go on after a countdown, unless you stop them in To approve. No model reads one before its countdown ends or you approve it.
        {' '}New seconds count for countdowns that start later.
      </p>
      {paused && <p role="status" className="px-4 py-1 text-xs text-foreground">Automatic approval is paused. Every message waits for you until you resume it.</p>}
      {problem !== null && <p role="alert" className="break-words px-4 py-1 text-xs text-destructive">{problem}</p>}
      {!loaded
        ? query.isError
          ? <p className="px-4 py-3 text-xs text-destructive">Could not load the people with automatic approval.</p>
          : <p className={text}>Loading the people…</p>
        : people === undefined
          ? <p className={text}>This device cannot manage automatic approval. Open Settings on the machine itself.</p>
          : people.length === 0
            ? <p className={text}>No messages go on automatically. Switch it on at a message that waits in To approve.</p>
            : (
              <ul aria-label="People with automatic approval" className="divide-y divide-border">
                {people.map((person) => <PersonRow key={`${person.id} ${person.seconds}`} person={person} busy={isBusy} onChange={(wanted) => void change(wanted)} />)}
              </ul>
            )}
    </div>
  );
}
