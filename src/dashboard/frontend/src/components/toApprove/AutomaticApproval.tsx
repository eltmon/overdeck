/**
 * Automatic approval on a card of "To approve" (PAN-8246): the switch for the writer, whose messages then go on by
 * themselves, and the countdown of this message. The machine counts; the page only shows the time that is left.
 * `OutgoingApproval.tsx` uses the same switch and countdown for messages of Overdeck (PAN-8410).
 * `WorkSwitch` is no countdown: it says what the writer may ask for in this place (PAN-8477).
 */
import { type ReactNode, useId, useState } from 'react';
import { AUTOMATIC_SECONDS, countdownWords, mayStartWorkLabel } from '@overdeck/contracts';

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

type Automatic = NonNullable<ToApproveEntry['automatic']>;
type Countdown = NonNullable<Automatic['countdown']>;
/** A message of somebody else goes on to Overdeck, one of Overdeck goes out. */
type Way = 'on' | 'out';

/** A leaf, because it renders every second. */
function TimeLeft({ countdown, way }: { countdown: Countdown; way: Way }) {
  const left = secondsLeft(countdown, useNow(1_000));
  return <p data-testid="to-approve-countdown" className="text-[13px] tabular-nums text-foreground">{left === 0 ? `Goes ${way} now…` : `Goes ${way} in ${timeLeft(left)}.`}</p>;
}

/** The time that is left, and nothing visible while the message does not count. */
export function CountdownLine({ countdown, way }: { countdown: Countdown | null; way: Way }) {
  return (
    <>
      {countdown && <TimeLeft countdown={countdown} way={way} />}
      {/* Read out once at the start, not every second. */}
      <p role="status" className="sr-only">{countdown ? `This message goes ${way} in ${countdownWords(countdown.seconds)} unless you stop it.` : ''}</p>
    </>
  );
}

function NextOf({ countdowns, way }: { countdowns: readonly Countdown[]; way: Way | 'on or out' }) {
  const now = useNow(1_000);
  const left = Math.min(...countdowns.map((countdown) => secondsLeft(countdown, now)));
  const time = left === 0 ? 'now' : `in ${timeLeft(left)}`;
  return (
    <p data-testid="to-approve-automatic-summary" className="px-1 text-xs tabular-nums text-foreground">
      {countdowns.length === 1 ? `1 message goes ${way} automatically, ${time}.` : `${countdowns.length} messages go ${way} automatically, the next one ${time}.`}
    </p>
  );
}

/** Above the cards: how many messages count, and when the next one goes. */
export function AutomaticSummary({ entries }: { entries: readonly ToApproveEntry[] }) {
  const counting = entries.filter(({ automatic }) => automatic?.countdown);
  if (counting.length === 0) return null;
  const out = counting.filter(({ kind }) => kind === 'answer').length;
  return <NextOf countdowns={counting.flatMap(({ automatic }) => automatic?.countdown ?? [])} way={out === 0 ? 'on' : out === counting.length ? 'out' : 'on or out'} />;
}

export interface AutomaticApprovalProps {
  readonly entry: ToApproveEntry;
  /** Automatic approval is paused for everybody. */
  readonly paused: boolean;
  readonly disabled: boolean;
  onSwitchOn(seconds: number): void;
  onRemove(ruleId: string): void;
}

/** Why a message with a rule does not count, or null. */
export function stoppedText({ rule, countdown, stopped }: Automatic, paused: boolean): ReactNode {
  if (rule === null || countdown !== null) return null;
  if (paused) return <>Automatic approval is paused. Resume it in <SettingsPath to="anywhere-automatic-approval" />.</>;
  return stopped === 'owner' ? 'You stopped the countdown. This message waits for you.' : null;
}

interface RuleSwitchProps extends Pick<AutomaticApprovalProps, 'disabled' | 'onSwitchOn' | 'onRemove'> {
  readonly rule: Automatic['rule'];
  /** The label up to the seconds. */
  readonly before: string;
  /** What a screen reader calls the field for the seconds. */
  readonly fieldLabel: string;
}

/** The tick box for one person, with the seconds beside it. */
export function RuleSwitch({ rule, before, fieldLabel, disabled, onSwitchOn, onRemove }: RuleSwitchProps) {
  const boxId = useId();
  const [typed, setTyped] = useState(String(AUTOMATIC_SECONDS.default));
  const seconds = automaticSecondsOf(typed);
  return (
    <>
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
                aria-label={fieldLabel}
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
    </>
  );
}

/** For whom the rule is, and how far it goes. */
function whereItHolds(entry: ToApproveEntry): string {
  const writer = writerOf(entry);
  if (entry.service === 'shared-session') return `Only ${writer}, and only until this shared session ends.`;
  if (entry.service === 'team') return `Only ${writer}, in every project that this team shares with you.`;
  if (entry.service === 'machine') return 'Only this machine, not others of the same person.';
  if (entry.service === 'app') return 'Only this app.';
  return `Only this account of ${writer} in ${SERVICE_LABELS[entry.service]}, in every place there. Not somebody else with the same name.`;
}

/** Nothing for a message of Overdeck, and nothing from a machine that has no countdown. */
export function AutomaticApproval({ entry, paused, disabled, onSwitchOn, onRemove }: AutomaticApprovalProps) {
  const { automatic } = entry;
  if (entry.kind === 'answer' || !automatic) return null;

  const writer = writerOf(entry);
  const state = stoppedText(automatic, paused);
  return (
    <div data-testid="to-approve-automatic" className="space-y-1 text-xs text-muted-foreground">
      <CountdownLine countdown={automatic.countdown} way="on" />
      {state && <p className="text-foreground">{state}</p>}
      <RuleSwitch
        rule={automatic.rule}
        before={`Approve messages of ${writer} automatically after`}
        fieldLabel={`Seconds before a message of ${writer} goes on`}
        disabled={disabled}
        onSwitchOn={onSwitchOn}
        onRemove={onRemove}
      />
      <p className="break-words">{whereItHolds(entry)}</p>
    </div>
  );
}

export interface WorkSwitchProps {
  readonly entry: ToApproveEntry;
  readonly disabled: boolean;
  onChange(asker: string, mayStartWork: boolean): void;
}

/** Nothing for a message that goes anywhere but to the conversation of its connected place. */
export function WorkSwitch({ entry, disabled, onChange }: WorkSwitchProps) {
  const { work } = entry;
  if (!work) return null;
  return (
    <div data-testid="to-approve-work" className="space-y-1 text-xs text-muted-foreground">
      <label className="flex items-start gap-2 text-foreground">
        <input
          type="checkbox"
          checked={work.on}
          disabled={disabled}
          onChange={() => onChange(work.key, !work.on)}
          className="h-4 w-4 shrink-0 accent-primary max-sm:my-3.5"
        />
        <span className="flex min-w-0 flex-1 items-center max-sm:min-h-touch"><span className="min-w-0 break-words max-sm:py-2">{mayStartWorkLabel(writerOf(entry), work.placeLabel)}</span></span>
      </label>
      <p className="break-words">Spending money, deletions, settings, secrets and work outside the project still need you.</p>
    </div>
  );
}
