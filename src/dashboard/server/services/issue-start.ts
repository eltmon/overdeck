/**
 * PAN-7978: adds to each derived state how the last start of the issue went, while it is open or after it failed.
 *
 * A failed start leaves no trace in git, the tracker or a pane, and it can happen without a workspace. So each start
 * appends `issue.start` events, which never leave the server; every tab gets the result as `DerivedIssueState.start`.
 * They are read once at the start of the service, and a subscription keeps the newest one of each issue in memory.
 * See `docs/ISSUE-VIEW.md`.
 */
import type { DerivedIssueState, IssueStartEvent } from '@overdeck/contracts';
import { Effect } from 'effect';

import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { getEventStore, type StoredEvent } from '../event-store.js';

const EVENT_TYPE = 'issue.start';
const RESTARTED = 'Overdeck restarted during the start.';
/** A later state shows by itself that the start worked. */
const STATES: ReadonlySet<DerivedIssueState['state']> = new Set(['backlog', 'parked', 'planned', 'working']);

type Start = NonNullable<DerivedIssueState['start']>;
type StartRecord = IssueStartEvent['payload'];
/** `cutOff`: it was open when the service started, so nobody will record its end. */
interface Known { readonly start: Start; readonly cutOff: boolean }

/** By issue: a start that is open or failed. Null until the events are read. */
let known: Map<string, Known> | null = null;

/** Appends one record. A record that cannot be written is logged and never stops the start itself. */
export function appendIssueStart(
  eventStore: { readonly append: (event: Record<string, unknown>) => Effect.Effect<unknown, unknown> },
  record: StartRecord,
): Effect.Effect<void> {
  return Effect.suspend(() => eventStore.append({ type: EVENT_TYPE, timestamp: new Date().toISOString(), payload: record })).pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => Effect.sync(() => console.warn(`[issue-start] ${record.issueId}: "${record.phase}" is not recorded:`, cause))),
  );
}

/** The text of a thrown value or a typed error, as the `reason` of a failed start. */
export function startErrorText(error: unknown): string {
  const { message, _tag } = (error ?? {}) as { message?: string; _tag?: string };
  return message || _tag || String(error);
}

/** Takes the event into the list. Returns its issue, or null when it is not a valid record. */
function take(list: Map<string, Known>, event: StoredEvent, cutOff: boolean): string | null {
  if (event.type !== EVENT_TYPE) return null;
  const { issueId: rawId, step, phase, reason } = (event.payload ?? {}) as Partial<Record<keyof StartRecord, unknown>>;
  if (typeof rawId !== 'string' || (step !== 'plan' && step !== 'work')) return null;
  const issueId = rawId.toUpperCase();
  const base = { step, at: event.timestamp } as const;
  if (phase === 'accepted') list.set(issueId, { start: { phase: 'preparing', ...base }, cutOff });
  else if (phase === 'failed') list.set(issueId, { start: { phase: 'failed', ...base, ...(typeof reason === 'string' ? { reason } : {}) }, cutOff: false });
  else if (phase === 'ended') list.delete(issueId);
  else return null;
  return issueId;
}

/** `onChange`: the start of the issue changed. Returns the function that stops the service. */
export function startIssueStarts(onChange: (issueId: string) => void): () => void {
  const store = getEventStore();
  // One tick reads and subscribes, so no event falls between them.
  const list = new Map<string, Known>();
  try {
    for (const event of store.queryByTypesSince([EVENT_TYPE], 0)) take(list, event, true);
  } catch (error) {
    console.warn('[issue-start] how the starts went is not known:', error);
    return () => {};
  }
  known = list;
  const unsubscribe = store.subscribe((event) => {
    const issueId = take(list, event, false);
    if (issueId) onChange(issueId);
  });
  // Their states may have been derived before the events were read.
  for (const issueId of list.keys()) onChange(issueId);
  return () => {
    unsubscribe();
    known = null;
  };
}

/** Did this agent start or resume after `at`, without a failure since? */
function startedAfter(agentId: string, at: string): boolean {
  const agent = getAgentState(agentId);
  const started = Math.max(...[agent?.startedAt, agent?.lastResumeAt].map((time) => Date.parse(time ?? '') || 0));
  return started > Date.parse(at) && !(Date.parse(agent?.lastFailureAt ?? '') > started);
}

/** A failed or cut-off start that an agent made good, also one from the command line. */
function overtaken({ start, cutOff }: Known, state: DerivedIssueState): boolean {
  const id = state.issueId.toLowerCase();
  if (startedAfter(`agent-${id}`, start.at)) return true;
  // The planner's row is written before its launch, so after a cut-off start only the planner itself or its plan counts.
  if (cutOff) return start.step === 'plan' && (state.plan === 'planning' || state.state === 'planned');
  return startedAfter(`planning-${id}`, start.at);
}

/** The states with `start`. Never throws: a state whose start cannot be found stays as it is. */
export function addIssueStart(states: Map<string, DerivedIssueState>): Map<string, DerivedIssueState> {
  if (!known || known.size === 0) return states;
  const added = new Map(states);
  for (const [key, state] of states) {
    const issueId = state.issueId.toUpperCase();
    const entry = known.get(issueId);
    if (!entry || !STATES.has(state.state)) continue;
    try {
      if (entry.start.phase === 'preparing' && !entry.cutOff) added.set(key, { ...state, start: entry.start });
      // Forgotten for good: a crash of that agent much later is not a failed start.
      else if (overtaken(entry, state)) known.delete(issueId);
      else added.set(key, { ...state, start: entry.cutOff ? { ...entry.start, phase: 'failed', reason: RESTARTED } : entry.start });
    } catch (error) {
      console.warn(`[issue-start] ${issueId}: how the start went is not known:`, error);
    }
  }
  return added;
}
