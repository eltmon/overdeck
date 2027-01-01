/**
 * Automatic approval on a card of "To approve" (PAN-8246): the switch for the writer, whose messages then go on by
 * themselves, and the countdown of this message. The machine counts; the page only shows the time that is left.
 */
import { useId, useState } from 'react';
import { AUTOMATIC_SECONDS, countdownWords } from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { automaticSecondsOf, keepKeys, SERVICE_LABELS, writerOf, type ToApproveEntry } from '../../lib/toApprove';
import { SettingsPath } from '../settings-path/SettingsPath';

/** "24 seconds", from two minutes on "2 min 5 s". */
function timeLeft(seconds: number): string {
  return seconds < 120 ? countdownWords(seconds) : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** The whole seconds until `endsAt`, never more than the countdown is long: the clock of the machine may be another one. */
function secondsLeft({ endsAt, seconds }: { endsAt: string; seconds: number }, now: Date): number {
  return Math.min(seconds, Math.max(0, Math.ceil((Date.parse(endsAt) - now.getTime()) / 1_000)));
}

type Countdown = NonNullable<NonNullable<ToApproveEntry['automatic']>['countdown']>;

/** A leaf, because it renders every second. */
function TimeLeft({ countdown }: { countdown: Countdown }) {
  const left = secondsLeft(countdown, useNow(1_000));
  return <p data-testid="to-approve-countdown" className="text-[13px] tabular-nums text-foreground">{left === 0 ? 'Goes on now…' : `Goes on in ${timeLeft(left)}.`}</p>;
}

function NextOf({ countdowns }: { countdowns: readonly Countdown[] }) {
  const now = useNow(1_000);
  const left = Math.min(...countdowns.map((countdown) => secondsLeft(countdown, now)));
  const time = left === 0 ? 'now' : `in ${timeLeft(left)}`;
  return (
    <p data-testid="to-approve-automatic-summary" className="px-1 text-xs tabular-nums text-foreground">
      {countdowns.length === 1 ? `1 message goes on automatically, ${time}.` : `${countdowns.length} messages go on automatically, the next one ${time}.`}
    </p>
  );
}

/** Above the cards: how many messages count, and when the next one goes on. */
export function AutomaticSummary({ entries }: { entries: readonly ToApproveEntry[] }) {
  const countdowns = entries.flatMap(({ automatic }) => automatic?.countdown ?? []);
  return countdowns.length === 0 ? null : <NextOf countdowns={countdowns} />;
}

export interface AutomaticApprovalProps {
  readonly entry: ToApproveEntry;
  /** Automatic approval is paused for everybody. */
  readonly paused: boolean;
  readonly disabled: boolean;
  onSwitchOn(seconds: number): void;
  onRemove(ruleId: string): void;
}

/** Nothing for an answer, which always waits, and nothing from a machine that has no countdown. */
export function AutomaticApproval({ entry, paused, disabled, onSwitchOn, onRemove }: AutomaticApprovalProps) {
  const boxId = useId();
  const [typed, setTyped] = useState(String(AUTOMATIC_SECONDS.default));
  const { automatic } = entry;
  if (entry.kind === 'answer' || !automatic) return null;

  const { rule, countdown, stopped } = automatic;
  const writer = writerOf(entry);
  const seconds = automaticSecondsOf(typed);
  const before = `Approve messages of ${writer} automatically after`;
  const state = rule === null || countdown !== null
    ? null
    : paused
      ? <>Automatic approval is paused. Resume it in <SettingsPath to="anywhere-automatic-approval" />.</>
      : stopped === 'owner' ? 'You stopped the countdown. This message waits for you.' : null;

  return (
    <div data-testid="to-approve-automatic" className="space-y-1 text-xs text-muted-foreground">
      {countdown && <TimeLeft countdown={countdown} />}
      {/* Read out once at the start, not every second. */}
      <p role="status" className="sr-only">{countdown ? `This message goes on in ${countdownWords(countdown.seconds)} unless you stop it.` : ''}</p>
      {state && <p className="text-foreground">{state}</p>}
      <div className="flex items-start gap-2 text-foreground">
        <input
          id={boxId}
          type="checkbox"
          aria-label={`${before} ${rule ? countdownWords(rule.seconds) : `${typed} seconds`}`}
          checked={rule !== null}
          disabled={disabled || (rule === null && seconds === null)}
          onChange={() => {
            if (rule) onRemove(rule.id);
            else if (seconds !== null) onSwitchOn(seconds);
          }}
          className="h-4 w-4 shrink-0 accent-primary max-sm:my-3.5"
        />
        {/* The text wraps beside the box, not under it. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 max-sm:min-h-touch">
          <label htmlFor={boxId} className="min-w-0 break-words max-sm:py-2">{rule ? `${before} ${countdownWords(rule.seconds)}` : before}</label>
          {rule === null && (
            <span className="inline-flex items-center gap-1.5">
              <input
                type="number"
                inputMode="numeric"
                aria-label={`Seconds before a message of ${writer} goes on`}
                aria-invalid={seconds === null}
                min={AUTOMATIC_SECONDS.min}
                max={AUTOMATIC_SECONDS.max}
                step={1}
                value={typed}
                disabled={disabled}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={keepKeys}
                className="w-16 rounded-md border border-input bg-background px-1.5 py-0.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-sm:min-h-touch max-sm:w-20 max-sm:text-base"
              />
              seconds
            </span>
          )}
        </div>
      </div>
      {rule === null && seconds === null && <p className="text-foreground">{`Enter a whole number from ${AUTOMATIC_SECONDS.min} to ${AUTOMATIC_SECONDS.max.toLocaleString('en-US')}.`}</p>}
      <p className="break-words">{`Only this account of ${writer} in ${SERVICE_LABELS[entry.service]}, in every place there. Not somebody else with the same name.`}</p>
    </div>
  );
}
