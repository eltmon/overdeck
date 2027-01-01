/**
 * PAN-8192 WI-3: the form of a rule that gives a managed bot work, at `/bots?view=rules&rule=new` or `&rule=<id>`, and what a
 * rule would do (`RulePreview`).
 *
 * It saves a draft. An edit sends only what somebody changed, and the rule stands still until the operator reads it in the list
 * and switches it on. The server checks every field and who may use which place; the form keeps no rule of its own.
 */
import { cloneElement, type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ISSUE_STATES,
  ISSUE_WORDS,
  type IssueState,
  MANAGED_BOT_RULE_ACTION_LABELS,
  MANAGED_BOT_RULE_ACTIONS,
  MANAGED_BOT_RULE_EVENTS,
  MANAGED_BOT_RULE_NAME_MAX,
  MANAGED_BOT_RULE_TASK_MAX,
  type ManagedBotChatView,
  type ManagedBotEntry,
  type ManagedBotRule,
  type ManagedBotRuleAction,
  type ManagedBotRuleDestination,
  type ManagedBotRuleEventSource,
  managedBotRuleEventText,
  type ManagedBotRuleInput,
  type ManagedBotRulePrecheck,
  type ManagedBotRulePreview,
  type ManagedBotRuleRoom,
  type ManagedBotRuleTriggerInput,
  type PrChecksState,
  type PullRequestState,
  SCHEDULE_PRESET_DAYS,
} from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { browserTimeZone, REPEAT_OPTIONS, type RepeatMode } from '../chat/ConversationScheduleDialog';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY } from './managedBotChatsApi';
import { addManagedBotRule, changeManagedBotRule, previewManagedBotRule, useManagedBotRuleRooms } from './managedBotRulesApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable}`;
const SELECT = `${formStyles.select} ${touchable}`;

type EventWhen = ManagedBotRuleEventSource;
type When = RepeatMode | 'interval' | 'once' | EventWhen;
const WHENS: readonly (readonly [value: When, label: string])[] = [
  ...REPEAT_OPTIONS.map(({ value, label }) => [value, label] as const),
  ['interval', 'Every few hours'], ['once', 'Once'],
  ['github', 'When something happens on GitHub'], ['webhook', 'When something calls its address (webhook)'], ['chat', 'When somebody writes to Overdeck in a connected chat'],
  ['mail', 'When a mail arrives'], ['calendar', 'Before a meeting'], ['app', 'When a connected app reports something'],
];
/** What has to be connected first (PAN-8197). */
const NEEDS: Partial<Record<When, string>> = {
  mail: 'This needs the access Read mail of Google.', calendar: 'This needs the access Read calendars of Google. How long before a meeting, you choose there.', app: 'This needs an app of Composio, with its events turned on.',
};
const DAYS: Record<string, string> = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' };

const ISSUE_LABELS: Record<IssueState, string> = {
  backlog: ISSUE_WORDS.notStarted, parked: ISSUE_WORDS.parked, planned: ISSUE_WORDS.plannedNotStarted, working: ISSUE_WORDS.building, 'in-review': ISSUE_WORDS.inReview,
  'changes-requested': ISSUE_WORDS.changesRequested, ready: ISSUE_WORDS.ready, merged: ISSUE_WORDS.merged, closed: ISSUE_WORDS.closed,
};
const PULL_REQUEST_LABELS: Record<PullRequestState, string> = { open: 'Open', merged: 'Merged', closed: 'Closed without a merge' };
const CHECKS_LABELS: Record<PrChecksState, string> = { green: 'All green', red: 'Some failed', pending: 'Still running' };
const keysOf = <T extends string>(labels: Record<T, string>): T[] => Object.keys(labels) as T[];

interface Form {
  bot: string;
  name: string;
  task: string;
  when: When;
  time: string;
  day: string;
  cron: string;
  timeZone: string;
  /** What a field for a date and a time holds: a moment on the clock of this browser. */
  at: string;
  hours: string;
  events: readonly string[];
  actors: string;
  branches: string;
  /** Empty for no project. */
  project: string;
  /** `home`, `new`, `chat:<id>` or `room:<door>:<key>`. */
  place: string;
  actions: readonly ManagedBotRuleAction[];
  only: 'always' | ManagedBotRulePrecheck['kind'];
  issue: string;
  issueStates: readonly IssueState[];
  pullRequest: string;
  pullRequestStates: readonly PullRequestState[];
  checks: readonly PrChecksState[];
}

const BLANK: Form = {
  bot: '', name: '', task: '', when: 'daily', time: '09:00', day: 'mon', cron: '', timeZone: '', at: '', hours: '6', events: [], actors: '', branches: '', project: '', place: 'home',
  actions: [], only: 'always', issue: '', issueStates: [], pullRequest: '', pullRequestStates: ['open'], checks: [],
};

const placeOf = (destination: ManagedBotRuleDestination): string =>
  destination.kind === 'chat' ? `chat:${destination.chat}` : destination.kind === 'room' ? `room:${destination.door}:${destination.key}` : destination.kind;

function whenOf(trigger: ManagedBotRule['trigger']): Partial<Form> {
  switch (trigger.kind) {
    case 'event': return { when: trigger.source, events: trigger.events, actors: trigger.actors.join(', '), branches: trigger.branches.join(', ') };
    case 'interval': return { when: 'interval', hours: String(trigger.minutes / 60) };
    case 'once': {
      const at = new Date(trigger.at);
      return { when: 'once', at: new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) };
    }
    case 'cron': {
      const { cron, timeZone } = trigger;
      // The server keeps "every day at 09:00" as a cron.
      const [, minute, hour, day] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(cron) ?? [];
      if (minute === undefined || hour === undefined || day === undefined) return { when: cron === '0 * * * *' ? 'hourly' : 'cron', cron, timeZone };
      return { when: day === '*' ? 'daily' : day === '1-5' ? 'weekdays' : 'weekly', time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`, day: Object.keys(DAYS)[Number(day)] ?? 'mon', cron, timeZone };
    }
  }
}

function formOf(rule: ManagedBotRule): Form {
  const { botId, name, task, trigger, projectKey, destination, actions, precheck } = rule;
  return {
    ...BLANK, timeZone: browserTimeZone(), bot: botId, name, task, project: projectKey ?? '', place: placeOf(destination), actions, only: precheck?.kind ?? 'always', ...whenOf(trigger),
    ...(precheck?.kind === 'issue' ? { issue: precheck.issue, issueStates: precheck.states } : {}),
    ...(precheck?.kind === 'pull-request' ? { pullRequest: precheck.ref, pullRequestStates: precheck.states, checks: precheck.checks } : {}),
  };
}

const wordsIn = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);

function triggerOf({ when, time, day, cron, timeZone, at, hours, events, actors, branches }: Form): ManagedBotRuleTriggerInput {
  switch (when) {
    case 'hourly': return { kind: when, timeZone };
    case 'daily': case 'weekdays': return { kind: when, time, timeZone };
    case 'weekly': return { kind: when, time, day, timeZone };
    case 'cron': return { kind: when, cron, timeZone };
    case 'interval': return { kind: when, minutes: Math.round(Number(hours) * 60) };
    case 'once': return { kind: when, at: at === '' ? '' : new Date(at).toISOString() };
    case 'github': return { kind: 'event', source: when, events, actors: wordsIn(actors), branches: wordsIn(branches) };
    case 'webhook': return { kind: 'event', source: when, actors: wordsIn(actors), branches: wordsIn(branches) };
    case 'chat': case 'mail': return { kind: 'event', source: when, actors: wordsIn(actors) };
    case 'calendar': case 'app': return { kind: 'event', source: when };
  }
}

function destinationOf(place: string): ManagedBotRuleDestination {
  const [, kind, rest] = /^(chat|room):(.+)$/.exec(place) ?? [];
  if (kind === 'chat' && rest) return { kind, chat: rest };
  const [, door, key] = /^(slack|google-chat|telegram|discord|feishu|lark|imessage):(.+)$/.exec(rest ?? '') ?? [];
  return door && key ? { kind: 'room', door: door as ManagedBotRuleRoom['door'], key } : { kind: place === 'new' ? 'new' : 'home' };
}

function precheckOf({ only, issue, issueStates, pullRequest, pullRequestStates, checks }: Form): ManagedBotRulePrecheck | null {
  if (only === 'issue') return { kind: only, issue: issue.trim(), states: issueStates };
  if (only === 'pull-request') return { kind: only, ref: pullRequest.trim(), states: pullRequestStates, checks };
  return only === 'open-items' ? { kind: only } : null;
}

const inputOf = (form: Form): ManagedBotRuleInput => ({
  name: form.name.trim(), trigger: triggerOf(form), task: form.task.trim(), project: form.project === '' ? null : form.project, precheck: precheckOf(form), actions: form.actions, destination: destinationOf(form.place),
});

/** The fields somebody changed. */
function changesOf(form: Form, before: Form): Partial<ManagedBotRuleInput> {
  const known = inputOf(before);
  return Object.fromEntries(Object.entries(inputOf(form)).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(known[field as keyof ManagedBotRuleInput])));
}

/** What the browser does not see itself: a group of boxes has no `required`. */
function missingIn({ when, events, only, issueStates, pullRequestStates }: Form): string | null {
  if (when === 'github' && events.length === 0) return 'Choose what starts it.';
  if ((only === 'issue' && issueStates.length === 0) || (only === 'pull-request' && pullRequestStates.length === 0)) return 'Choose at least one state under “Only if”.';
  return null;
}

/** The server writes what is missing in a field without a capital letter, for every kind of caller. */
export const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

function costText({ runsPerWeek, usdPerRun }: ManagedBotRulePreview['cost'], money: (usd: number) => string): string {
  const often = runsPerWeek === null ? 'As often as it happens' : runsPerWeek < 1 ? 'Less than one run a week' : `About ${Math.round(runsPerWeek)} ${Math.round(runsPerWeek) === 1 ? 'run' : 'runs'} a week`;
  return `${often}. ${usdPerRun === null ? 'This bot has no answers yet, so nobody knows what a run costs.' : `An answer of this bot has cost ${money(usdPerRun)} on average.`}`;
}

export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="min-w-0 whitespace-pre-line break-words text-foreground">{children}</dd>
    </div>
  );
}

/** What the operator reads before a yes. `children`: more facts. */
export function RulePreview({ preview, children }: { preview: ManagedBotRulePreview; children?: ReactNode }) {
  const { destination, runtime, nextFires } = preview;
  const { formatCost } = useMoneyFormat();
  return (
    <dl data-testid="bot-rule-preview" className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <Fact name="When">{plain(preview.when)}</Fact>
      {nextFires.length > 0 && <Fact name="Next times">{nextFires.map(({ local }) => local).join('\n')}</Fact>}
      <Fact name="Only if">{preview.precheck === null ? 'Always' : plain(preview.precheck)}</Fact>
      <Fact name="May">{preview.actions.join('\n')}</Fact>
      <Fact name="Answers in">{plain(destination.label)}</Fact>
      {destination.readers.length > 0 && <Fact name="Read by">{destination.readers.map(plain).join(', ')}</Fact>}
      <Fact name="Runs with">{runtime.model}, {runtime.effort} effort</Fact>
      <Fact name="Cost">{costText(preview.cost, formatCost)}</Fact>
      {children}
    </dl>
  );
}

/** The hint describes the field and is not part of its name. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactElement<{ 'aria-describedby'?: string }> }) {
  const hintId = useId();
  return (
    <div className={formStyles.field}>
      <label className={formStyles.field}>
        <span className={formStyles.label}>{label}</span>
        {hint ? cloneElement(children, { 'aria-describedby': hintId }) : children}
      </label>
      {hint && <p id={hintId} className={formStyles.hint}>{hint}</p>}
    </div>
  );
}

export function Boxes<T extends string>({ legend, options, chosen, onChange }: { legend: string; options: readonly (readonly [value: T, label: string])[]; chosen: readonly T[]; onChange: (chosen: T[]) => void }) {
  return (
    <fieldset>
      <legend className={formStyles.label}>{legend}</legend>
      <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
        {options.map(([value, label]) => (
          <label key={value} className={`flex items-center gap-2 py-1 text-sm text-foreground ${touchable}`}>
            <input type="checkbox" checked={chosen.includes(value)} onChange={(event) => onChange(options.map(([option]) => option).filter((option) => (option === value ? event.target.checked : chosen.includes(option))))} />
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface PartProps {
  form: Form;
  set: (change: Partial<Form>) => void;
}

function WhenFields({ form, set }: PartProps) {
  const { when } = form;
  const isAtTime = when === 'daily' || when === 'weekdays' || when === 'weekly';
  const hasActors = when === 'github' || when === 'webhook' || when === 'chat' || when === 'mail';
  const isOptional = when === 'webhook' || when === 'mail';
  return (
    <>
      <Field label="When">
        <select className={SELECT} value={when} onChange={(event) => set({ when: event.target.value as When, events: [] })}>
          {WHENS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      {when === 'weekly' && (
        <Field label="Day">
          <select className={SELECT} value={form.day} onChange={(event) => set({ day: event.target.value })}>
            {SCHEDULE_PRESET_DAYS.map((day) => <option key={day} value={day}>{DAYS[day] ?? day}</option>)}
          </select>
        </Field>
      )}
      {isAtTime && <Field label="Time"><input type="time" required className={INPUT} value={form.time} onChange={(event) => set({ time: event.target.value })} /></Field>}
      {when === 'cron' && (
        <Field label="Cron expression" hint="Minute, hour, day of the month, month and day of the week. At least 15 minutes lie between two runs.">
          <input required className={`${INPUT} ${formStyles.mono}`} placeholder="0 9 * * 1-5" value={form.cron} onChange={(event) => set({ cron: event.target.value })} />
        </Field>
      )}
      {(isAtTime || when === 'cron' || when === 'hourly') && <Field label="Time zone"><input required className={INPUT} placeholder="America/New_York" value={form.timeZone} onChange={(event) => set({ timeZone: event.target.value })} /></Field>}
      {when === 'interval' && <Field label="Hours between two runs" hint="From 1 to 168, which is a week."><input type="number" required min={1} max={168} step="any" className={INPUT} value={form.hours} onChange={(event) => set({ hours: event.target.value })} /></Field>}
      {when === 'once' && <Field label="Day and time" hint="On the clock of this browser."><input type="datetime-local" required className={INPUT} value={form.at} onChange={(event) => set({ at: event.target.value })} /></Field>}
      {when === 'github' && <Boxes legend="What starts it" options={MANAGED_BOT_RULE_EVENTS.github.map((event) => [event, managedBotRuleEventText(event)] as const)} chosen={MANAGED_BOT_RULE_EVENTS.github.filter((event) => form.events.includes(event))} onChange={(events) => set({ events })} />}
      {NEEDS[when] && <p className={formStyles.hint}>{NEEDS[when]} Connect it for the bot and the project of this rule, under Memory and tools, Accounts and apps.</p>}
      {hasActors && (
        <Field
          label={when === 'mail' ? 'Only mail from (optional)' : isOptional ? 'Who can start it (optional)' : 'Who can start it'}
          hint={when === 'github' ? 'GitHub logins, with commas between them. What others do starts nothing.'
            : when === 'chat' ? 'Such as slack:U0123, google-chat:users/123, telegram:42 or lark:ou_1a2b, with commas between them.'
              : when === 'mail' ? 'Addresses, with commas between them. Only mail whose sender Gmail has proved counts then. Empty is all mail with the labels you chose.'
                : 'GitHub logins. They need a webhook that GitHub signs. Empty is anybody who has its address. After you save it, `pan triggers add --bot-rule` gives the address.'}
        >
          <input required={!isOptional} className={INPUT} value={form.actors} onChange={(event) => set({ actors: event.target.value })} />
        </Field>
      )}
      {(when === 'github' || when === 'webhook') && <Field label="Branches (optional)" hint="Only for events on these. feature/* takes all that begin so."><input className={INPUT} placeholder="main, feature/*" value={form.branches} onChange={(event) => set({ branches: event.target.value })} /></Field>}
    </>
  );
}

function OnlyFields({ form, set }: PartProps) {
  return (
    <>
      <Field label="Only if" hint="When it does not hold, the run is skipped, no agent starts, and the reason is kept.">
        <select className={SELECT} value={form.only} onChange={(event) => set({ only: event.target.value as Form['only'] })}>
          <option value="always">Always</option>
          <option value="open-items">The bot has an open item for this person</option>
          <option value="issue">An issue is in a certain state</option>
          <option value="pull-request">A pull request is in a certain state</option>
        </select>
      </Field>
      {form.only === 'issue' && <Field label="Issue"><input required className={INPUT} placeholder="PAN-123" value={form.issue} onChange={(event) => set({ issue: event.target.value })} /></Field>}
      {form.only === 'issue' && <Boxes legend="State of the issue" options={ISSUE_STATES.map((state) => [state, ISSUE_LABELS[state]] as const)} chosen={form.issueStates} onChange={(issueStates) => set({ issueStates })} />}
      {form.only === 'pull-request' && (
        <>
          <Field label="Pull request"><input required className={INPUT} placeholder="owner/repository#12" value={form.pullRequest} onChange={(event) => set({ pullRequest: event.target.value })} /></Field>
          <Boxes legend="State of the pull request" options={keysOf(PULL_REQUEST_LABELS).map((state) => [state, PULL_REQUEST_LABELS[state]] as const)} chosen={form.pullRequestStates} onChange={(pullRequestStates) => set({ pullRequestStates })} />
          <Boxes legend="Its checks (none chosen: any)" options={keysOf(CHECKS_LABELS).map((state) => [state, CHECKS_LABELS[state]] as const)} chosen={form.checks} onChange={(checks) => set({ checks })} />
        </>
      )}
    </>
  );
}

const roomName = ({ label, about, usedAt }: ManagedBotRuleRoom, now: Date): string => [plain(label), about, `used ${formatRelativeTime(usedAt, now)}`].filter(Boolean).join(' · ');

function PlaceFields({ form, set, bot, rule, chats, rooms }: PartProps & { bot: ManagedBotEntry | null; rule: ManagedBotRule | null; chats: readonly ManagedBotChatView[]; rooms: readonly ManagedBotRuleRoom[] }) {
  const [now] = useState(() => new Date());
  const places: (readonly [value: string, label: string, project: string | null])[] = [
    ...chats.filter((chat) => chat.kind === 'side' && chat.closedAt === null && chat.botId === form.bot).map((chat) => [`chat:${chat.id}`, `Chat: ${plain(chat.title)}`, chat.projectKey] as const),
    ...rooms.map((room) => [`room:${room.door}:${room.key}`, roomName(room, now), room.projectKey] as const),
  ];
  const home = chats.find((chat) => chat.kind === 'home' && chat.botId === form.bot);
  const isKnown = form.place === 'home' || form.place === 'new' || places.some(([value]) => value === form.place);
  const isRoom = form.place.startsWith('room:');
  function choose(place: string) {
    // A chat works on one project, and so does the rule that answers there.
    const project = place === 'home' ? home?.projectKey : places.find(([value]) => value === place)?.[2];
    set({ place, ...(project == null ? {} : { project }) });
  }
  return (
    <>
      <Field label="Where it answers" hint={isRoom ? 'The run works in a chat of its own, and only its answer goes to the thread. Everybody who can read the thread can read it.' : 'Home is the private chat of this person with the bot.'}>
        <select className={SELECT} value={form.place} onChange={(event) => choose(event.target.value)}>
          <option value="home">Home</option>
          <option value="new">A new chat for each run</option>
          {!isKnown && <option value={form.place}>{rule?.destination.kind === 'room' && rule.destination.label ? plain(rule.destination.label) : 'The chat it has now'}</option>}
          {places.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      <Field label="Project">
        <select className={SELECT} value={form.project} onChange={(event) => set({ project: event.target.value })}>
          <option value="">No project</option>
          {[...new Set([...(bot?.projects ?? []), ...(form.project === '' ? [] : [form.project])])].map((project) => <option key={project} value={project}>{project}</option>)}
        </select>
      </Field>
    </>
  );
}

interface RuleFormProps {
  /** Null for a new rule. */
  rule: ManagedBotRule | null;
  bots: readonly ManagedBotEntry[];
  onSaved: (rule: ManagedBotRule) => void;
  onClose: () => void;
}

export function RuleForm({ rule, bots, onSaved, onClose }: RuleFormProps) {
  const makers = bots.filter(({ status }) => status !== 'archived');
  // What an edit started from, also when the rule changes meanwhile: the server refuses the old version then.
  const [start] = useState<Form>(() => {
    if (rule) return formOf(rule);
    const [only] = makers.length === 1 ? makers : [];
    return { ...BLANK, timeZone: browserTimeZone(), bot: only?.id ?? '', project: only?.projects.length === 1 ? only.projects[0]! : '' };
  });
  const [version] = useState(rule?.version ?? 0);
  const [form, setForm] = useState(start);
  const [preview, setPreview] = useState<ManagedBotRulePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const chats = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, retry: false, networkMode: 'always' });
  const rooms = useManagedBotRuleRooms();
  const bot = bots.find(({ id }) => id === form.bot) ?? null;

  // The button that led here is gone with its page.
  useEffect(() => formRef.current?.querySelector<HTMLElement>('select, input')?.focus(), []);

  function set(change: Partial<Form>) {
    setPreview(null);
    setError(null);
    setForm((now) => ({ ...now, ...change }));
  }

  /** Sends the form, unless something is missing or another request is on its way. */
  async function ask<T>(request: () => Promise<{ ok: true; value: T } | { ok: false; failure: { error: string } }>, then: (value: T) => void) {
    if (isBusy || formRef.current?.reportValidity() === false) return;
    const missing = missingIn(form);
    setError(missing);
    if (missing) return;
    setIsBusy(true);
    const answer = await request();
    setIsBusy(false);
    if (answer.ok) then(answer.value);
    else setError(sentence(answer.failure.error));
  }

  function save() {
    if (rule === null) return void ask(() => addManagedBotRule(form.bot, inputOf(form)), onSaved);
    const changes = changesOf(form, start);
    if (Object.keys(changes).length === 0) return onClose();
    void ask(() => changeManagedBotRule(rule.id, { action: 'edit', version, ...changes }), (saved) => onSaved(saved as ManagedBotRule));
  }

  return (
    <form ref={formRef} aria-label={rule ? `Edit ${plain(rule.name)}` : 'New rule'} className={`${formStyles.form} max-w-xl`} onSubmit={(event) => { event.preventDefault(); save(); }}>
      {rule === null && (
        <Field label="Bot">
          <select required className={SELECT} value={form.bot} onChange={(event) => { const next = bots.find(({ id }) => id === event.target.value); set({ bot: event.target.value, place: 'home', project: next?.projects.length === 1 ? next.projects[0]! : '' }); }}>
            {form.bot === '' && <option value="" disabled>Choose a bot</option>}
            {makers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>
      )}
      <Field label="Name"><input required maxLength={MANAGED_BOT_RULE_NAME_MAX} className={INPUT} value={form.name} onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label="Task" hint="The bot reads this in every run. Nobody is there to answer a question then.">
        <textarea required rows={4} maxLength={MANAGED_BOT_RULE_TASK_MAX} className={formStyles.textarea} value={form.task} onChange={(event) => set({ task: event.target.value })} />
      </Field>
      <WhenFields form={form} set={set} />
      <PlaceFields form={form} set={set} bot={bot} rule={rule} chats={chats.data ?? []} rooms={rooms.data?.rooms ?? []} />
      {(chats.isError || rooms.isError) && <p className={formStyles.hint}>Could not load every chat this rule can answer in.</p>}
      <Boxes legend="What a run may do beside answering" options={MANAGED_BOT_RULE_ACTIONS.map((action) => [action, MANAGED_BOT_RULE_ACTION_LABELS[action]] as const)} chosen={form.actions} onChange={(actions) => set({ actions })} />
      <p className={formStyles.hint}>What needs your approval still needs it in every run.</p>
      <OnlyFields form={form} set={set} />
      {preview && <section aria-label="What it would do" className="rounded-lg border border-border p-3"><RulePreview preview={preview} /></section>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY} disabled={isBusy}>Save as draft</button>
        <button type="button" className={BUTTON} disabled={isBusy} onClick={() => void ask(() => previewManagedBotRule(form.bot, inputOf(form)), setPreview)}>Show what it would do</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
