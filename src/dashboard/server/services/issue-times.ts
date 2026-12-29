/**
 * PAN-7616: adds to each derived state how long the issue was in each step, and what is usual in its project.
 *
 * The steps come from the event store: `pipeline.journal`, `planning.started` and `issue.statusChanged`, which it keeps
 * for 7 days, also after a workspace is gone. They are read once at the start, and a subscription keeps the list in
 * memory. The workspace's own journal adds what is older, and what a CLI process wrote while the server was down.
 * A planned issue without an entry counts from its spec (PAN-7647).
 * Nothing is asked of GitHub and nothing is stored. See `docs/DASHBOARD-ARCHITECTURE.md`.
 */
import type { DerivedIssueState, IssueStepSpan } from '@overdeck/contracts';

import { deliveryStartsOfIssue } from '../../../lib/cloister/delivery-timelines.js';
import { firstBuildKnown, issueSpans, stepEntry, usualRounds, withDeliveryStart, type StepEntry } from '../../../lib/cloister/issue-steps.js';
import { readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { planFinalizedAt } from '../../../lib/overdeck/derived-spec-exists.js';
import { getReviewWorkspacePath } from '../../../lib/overdeck/issue-projects.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { issueRecordsFolder } from '../../../lib/workspaces/kept-records.js';
import { getEventStore, type StoredEvent } from '../event-store.js';

const EVENT_TYPES = ['pipeline.journal', 'planning.started', 'issue.statusChanged'];
const HOUR_MS = 60 * 60_000;
/** A closed issue carries its spans for so long. */
export const CLOSED_TIMES_KEPT_MS = 24 * HOUR_MS;
/** The event store keeps its events for so long; an issue without a newer one leaves the list too. */
const EVENTS_KEPT_MS = 7 * 24 * HOUR_MS;

type Entries = Map<string, StepEntry[]>;
interface Usual { readonly at: number; readonly byProject: ReadonlyMap<string, Record<string, number>> }

/** Null until the events are read, and when they could not be: then no state gets times. */
let entries: Entries | null = null;
let usual: Usual | null = null;
/** Issues that were derived before the events were read. */
const early = new Set<string>();

/** The step entry of an event, with its issue. */
function fromEvent(event: StoredEvent): { issueId: string; entry: StepEntry } | null {
  const payload = event.payload as { issueId?: unknown; canonicalStatus?: unknown; ticketStatusKept?: unknown; entry?: { at: string; type: string } } | null;
  if (typeof payload?.issueId !== 'string') return null;
  const issueId = payload.issueId.toUpperCase();
  const of = (entry: Parameters<typeof stepEntry>[0]) => {
    const known = stepEntry(entry);
    return known && { issueId, entry: known };
  };
  if (event.type === 'pipeline.journal') return payload.entry ? of(payload.entry) : null;
  if (event.type === 'planning.started') return of({ at: event.timestamp, type: event.type });
  // A ticket whose status the tracker owns is not closed by Overdeck's own close-out.
  if (event.type === 'issue.statusChanged' && payload.canonicalStatus === 'done' && payload.ticketStatusKept !== true) {
    return of({ at: event.timestamp, type: 'issue.done' });
  }
  return null;
}

function add(list: Entries, { issueId, entry }: { issueId: string; entry: StepEntry }): void {
  const known = list.get(issueId);
  if (known) known.push(entry); else list.set(issueId, [entry]);
}

/** `onStep`: the issue may be in another step now. Returns the function that stops the service. */
export function startIssueTimes(onStep: (issueId: string) => void): () => void {
  const store = getEventStore();
  // One tick reads and subscribes, so no event falls between them.
  try {
    const read: Entries = new Map();
    for (const event of store.queryByTypesSince(EVENT_TYPES, 0)) {
      const step = fromEvent(event);
      if (step) add(read, step);
    }
    entries = read;
  } catch (error) {
    console.warn('[issue-times] the steps of the issues are not known:', error);
    return () => {};
  }
  const unsubscribe = store.subscribe((event) => {
    const step = entries && EVENT_TYPES.includes(event.type) ? fromEvent(event) : null;
    if (!step) return;
    add(entries!, step);
    onStep(step.issueId);
  });
  for (const issueId of early) if (entries.has(issueId)) onStep(issueId);
  early.clear();
  return () => {
    unsubscribe();
    entries = null;
    usual = null;
    early.clear();
  };
}

function usualOf(known: Entries, projectKey: string, now: number): Record<string, number> {
  if (!usual || now - usual.at >= HOUR_MS) {
    const spans = new Map<string, IssueStepSpan[][]>();
    for (const [issueId, steps] of known) {
      if (steps.every(({ at }) => now - at > EVENTS_KEPT_MS)) {
        known.delete(issueId);
        continue;
      }
      if (!steps.some(({ type }) => type === 'merge.completed')) continue;
      const key = resolveProjectFromIssueSync(issueId)?.projectKey;
      if (key) spans.set(key, [...spans.get(key) ?? [], issueSpans(steps)]);
    }
    usual = { at: now, byProject: new Map([...spans].map(([key, issues]) => [key, usualRounds(issues)])) };
  }
  return usual.byProject.get(projectKey) ?? {};
}

function spansOf(state: DerivedIssueState, held: readonly StepEntry[], now: number): IssueStepSpan[] {
  if (state.state === 'backlog') return [];
  const closed = state.state === 'closed';
  if (closed && !held.some(({ type, at }) => type === 'issue.done' && now - at < CLOSED_TIMES_KEPT_MS)) return [];
  const workspace = getReviewWorkspacePath(state.issueId);
  const journaled = workspace ? readPipelineJournal(issueRecordsFolder(state.issueId, workspace)).flatMap((entry) => stepEntry(entry) ?? []) : [];
  const spans = issueSpans([...held, ...journaled], state);
  return (closed || state.state === 'merged') && !firstBuildKnown(spans)
    ? withDeliveryStart(spans, deliveryStartsOfIssue(state.issueId))
    : spans;
}

/** PAN-7647: a wait for a start that no entry dates begins when the plan was finalized. Only this case reads a spec. */
async function withPlanMoment(state: DerivedIssueState, spans: IssueStepSpan[]): Promise<IssueStepSpan[]> {
  const last = spans.at(-1);
  if (state.state !== 'planned' || last?.step !== 'start' || last.from !== null) return spans;
  const roots = [getReviewWorkspacePath(state.issueId), resolveProjectFromIssueSync(state.issueId)?.projectPath];
  const from = await planFinalizedAt(state.issueId, roots.filter((root) => root != null));
  return from === null ? spans : [...spans.slice(0, -1), { ...last, from }];
}

/** The states with `times`. Never throws: a state whose times cannot be found stays as it is. */
export async function addIssueTimes(states: Map<string, DerivedIssueState>, projectKey: string): Promise<Map<string, DerivedIssueState>> {
  const known = entries; // The service can stop while a spec is read.
  if (!known) {
    for (const issueId of states.keys()) early.add(issueId);
    return states;
  }
  const now = Date.now();
  const added = new Map(states);
  let failure: unknown;
  try {
    const usualTimes = usualOf(known, projectKey, now);
    for (const [issueId, state] of states) {
      try {
        const spans = await withPlanMoment(state, spansOf(state, known.get(issueId) ?? [], now));
        if (spans.length > 0) added.set(issueId, { ...state, times: { spans, ...(Object.keys(usualTimes).length > 0 ? { usual: usualTimes } : {}) } });
      } catch (error) {
        failure = error; // One damaged record must not hide the times of the others.
      }
    }
  } catch (error) {
    failure = error;
  }
  if (failure) console.warn('[issue-times] the times of some issues are not known:', failure);
  return added;
}
