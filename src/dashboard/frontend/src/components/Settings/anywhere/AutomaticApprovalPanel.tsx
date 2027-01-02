/**
 * Settings → Anywhere → Automatic approval (PAN-8246 WI-6): the people whose messages go on by themselves after a
 * countdown, and the people for whom messages of Overdeck go out by themselves (PAN-8410). Both are switched on at a
 * message in "To approve"; here the owner changes the seconds, removes a person, or pauses all of them. Names are
 * third-party text and render as React text only.
 *
 * The third list is no countdown (PAN-8477): who may ask for work in a connected channel or space. It names everybody who
 * wrote there, because a message that went on by itself leaves no card to switch it on at.
 *
 * Above the lists stands the one setting of PAN-8465: whether the owner sees messages of Overdeck before they go out. It is
 * off by default, and the second list is there only while it is on, because else those messages go out at once.
 */
import { type ReactNode, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AUTOMATIC_SECONDS, mayStartWorkLabel, type MessageService, settingsPlaceLabel, type ToApproveAsker } from '@overdeck/contracts';

import { automaticSecondsOf, changePeople, SERVICE_LABELS, SHOW_FIRST_LABEL, useToApprove, type PeopleChange } from '../../../lib/toApprove';
import { TO_APPROVE_QUERY_KEY } from '../../../lib/watchedFeedKeys';
import { RowButton } from '../../home/sheet/RowButton';
import { Toggle } from '../Shared/Toggle';
import { settingsPlaceProps } from '../settingsPlace';

const TEXT = 'px-4 py-3 text-xs text-muted-foreground';
const DAY = { year: 'numeric', month: 'short', day: 'numeric' } as const;

/** One rule of either direction. */
interface Rule {
  readonly id: string;
  readonly service: MessageService;
  readonly personId: string;
  readonly personName: string | null;
  /** The only place where the rule holds; null: everywhere in the service. */
  readonly placeLabel: string | null;
  readonly seconds: number;
  readonly since: string;
}

interface PersonProps extends Pick<Rule, 'service' | 'personId' | 'personName' | 'placeLabel'> {
  /** Null: it is not switched on. */
  readonly since: string | null;
}

function Person({ service, personId, personName, placeLabel, since }: PersonProps) {
  return (
    <div className="min-w-0">
      <p className="break-words text-sm text-foreground">{personName ?? personId} <span className="text-xs text-muted-foreground">· {SERVICE_LABELS[service]}{placeLabel !== null && ` · ${placeLabel}`}</span></p>
      <p className="break-words text-xs text-muted-foreground">
        <span className="break-all font-mono-ui">{personId}</span>
        {since !== null && <>{' · Switched on '}<time dateTime={since}>{new Date(since).toLocaleDateString(undefined, DAY)}</time></>}
      </p>
    </div>
  );
}

function RuleRow({ rule, busy, onChange }: { rule: Rule; busy: boolean; onChange(change: PeopleChange): void }) {
  const { id, personId, personName, placeLabel, seconds } = rule;
  const [typed, setTyped] = useState(String(seconds));
  const person = personName ?? personId;
  // The same person can stand in both lists, and in the second one once for each place.
  const name = placeLabel === null ? person : `${person} in ${placeLabel}`;
  const wanted = automaticSecondsOf(typed);
  return (
    <li data-testid="automatic-person" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg px-4 py-2">
      <Person {...rule} />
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
            aria-label={placeLabel === null ? `Seconds before a message of ${name} goes on` : `Seconds before a message for ${name} goes out`}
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

interface RuleListProps {
  readonly title: string;
  readonly rules: readonly Rule[];
  readonly empty: string;
  readonly busy: boolean;
  /** What these rules do. */
  readonly children: ReactNode;
  onChange(change: PeopleChange): void;
}

function RuleList({ title, rules, empty, busy, children, onChange }: RuleListProps) {
  return (
    <section aria-label={title} className="py-1">
      <h4 className="px-4 text-xs font-medium text-foreground">{title}</h4>
      <p className="px-4 pb-1 text-xs text-muted-foreground">{children}</p>
      {rules.length === 0
        ? <p className={TEXT}>{empty}</p>
        : (
          <ul aria-label={title} className="divide-y divide-border">
            {rules.map((rule) => <RuleRow key={`${rule.id} ${rule.seconds}`} rule={rule} busy={busy} onChange={onChange} />)}
          </ul>
        )}
    </section>
  );
}

const WORK_TITLE = 'They may ask for work';

/** Who may ask for work. It has no countdown, so the pause and the setting above change nothing here. */
function WorkList({ askers, busy, onChange }: { askers: readonly ToApproveAsker[]; busy: boolean; onChange(change: PeopleChange): void }) {
  return (
    <section aria-label={WORK_TITLE} className="py-1">
      <h4 className="px-4 text-xs font-medium text-foreground">{WORK_TITLE}</h4>
      <p className="px-4 pb-1 text-xs text-muted-foreground">
        In a connected channel or space, Overdeck starts what these people ask for about the project of the conversation, without asking you first. Spending money, deletions, settings, secrets and other projects still need you.
      </p>
      {askers.length === 0
        ? <p className={TEXT}>Nobody else has written in a connected channel or space yet.</p>
        : (
          <ul aria-label={WORK_TITLE} className="divide-y divide-border">
            {askers.map((asker) => (
              <li key={asker.key} data-testid="work-person" className="flex items-center justify-between gap-4 rounded-lg px-4 py-2 max-sm:min-h-touch">
                <Person {...asker} />
                <Toggle
                  ariaLabel={mayStartWorkLabel(asker.personName ?? asker.personId, asker.placeLabel)}
                  checked={asker.since !== null}
                  disabled={busy}
                  onChange={(mayStartWork) => onChange({ asker: asker.key, mayStartWork })}
                />
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

export function AutomaticApprovalPanel() {
  const queryClient = useQueryClient();
  const { feed, loaded, query } = useToApprove();
  const [isBusy, setIsBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { people, recipients, askers, paused = false, showFirst } = feed;

  const change = async (wanted: PeopleChange) => {
    setIsBusy(true);
    const result = await changePeople(wanted);
    setProblem(result.ok ? null : result.problem);
    await queryClient.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY });
    setIsBusy(false);
  };

  return (
    <div {...settingsPlaceProps('anywhere-automatic-approval')} data-component="anywhere-automatic-approval-panel" className="scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('anywhere-automatic-approval')}</h3>
        {people !== undefined && (people.length > 0 || (recipients?.length ?? 0) > 0 || paused) && (
          <RowButton disabled={isBusy} onClick={() => void change({ paused: !paused })}>{paused ? 'Resume' : 'Pause all'}</RowButton>
        )}
      </div>
      {people !== undefined && showFirst !== undefined && (
        <div data-testid="show-first" className="flex items-center justify-between gap-4 px-4 py-2 max-sm:min-h-touch">
          <div className="min-w-0">
            <p className="break-words text-sm text-foreground">{SHOW_FIRST_LABEL}</p>
            <p className="break-words text-xs text-muted-foreground">
              {showFirst
                ? 'Answers with files and prepared messages wait in To approve, where you send them or let a countdown do it.'
                : 'Off: what Overdeck writes to Slack, Google Chat and other connected chats goes out at once, with its files. Messages of other people still wait for you.'}
            </p>
          </div>
          <Toggle ariaLabel={SHOW_FIRST_LABEL} checked={showFirst} disabled={isBusy} onChange={(wanted) => void change({ showFirst: wanted })} />
        </div>
      )}
      <p className="px-4 pb-1 text-xs text-muted-foreground">
        New seconds count for countdowns that start later.
      </p>
      {paused && <p role="status" className="px-4 py-1 text-xs text-foreground">Automatic approval is paused. Every message waits for you until you resume it.</p>}
      {problem !== null && <p role="alert" className="break-words px-4 py-1 text-xs text-destructive">{problem}</p>}
      {!loaded
        ? query.isError
          ? <p className="px-4 py-3 text-xs text-destructive">Could not load the people with automatic approval.</p>
          : <p className={TEXT}>Loading the people…</p>
        : people === undefined
          ? <p className={TEXT}>This device cannot manage automatic approval. Open Settings on the machine itself.</p>
          : (
            <>
              <RuleList
                title="Their messages go on to Overdeck"
                rules={people.map(({ writerId, writerName, ...rule }) => ({ ...rule, personId: writerId, personName: writerName, placeLabel: null }))}
                empty="No messages go on automatically. Switch it on at a message that waits in To approve."
                busy={isBusy}
                onChange={(wanted) => void change(wanted)}
              >
                Messages of these people go on after a countdown, unless you stop them in To approve. No model reads one before its countdown ends or you approve it.
              </RuleList>
              {recipients !== undefined && showFirst !== false && (
                <RuleList
                  title="Overdeck’s messages go out to them"
                  rules={recipients}
                  empty="No messages go out automatically. Switch it on at a message for that person in To approve."
                  busy={isBusy}
                  onChange={(wanted) => void change(wanted)}
                >
                  Answers with files, and messages that a conversation prepared, go out to these people after a countdown, unless you stop them in To approve. Everybody in the place can read them.
                </RuleList>
              )}
              {askers !== undefined && <WorkList askers={askers} busy={isBusy} onChange={(wanted) => void change(wanted)} />}
            </>
          )}
    </div>
  );
}
