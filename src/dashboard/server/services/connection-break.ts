/**
 * Broken connections to Claude (PAN-7651).
 *
 * When the connection breaks in the middle of an answer, Claude Code ends the
 * turn with an error record and waits at the prompt until somebody writes. This
 * service is the one writer for that case. It lets agents, gauntlet lanes, the
 * Flywheel and agent-started conversations go on by themselves; a conversation
 * of the operator is only shown, with Continue in its row.
 *
 * Every 15 s it looks at the end of each live Claude Code transcript
 * (`src/lib/agents/connection-break.ts`), which costs one `stat` per unchanged
 * file and no request. A break is due 30 s after its record, and after growing
 * pauses once tries failed. Then, one session after the other:
 *
 * 1. The network must answer: a default route exists, the network door does not
 *    rest the host, and one `HEAD` gets any HTTP status. This is asked only
 *    when a message would go out. A failed check types nothing, so an outage
 *    uses no tries up; it sets one growing pause for all sessions.
 * 2. Directly before typing, the transcript must still end in the same break
 *    and the pane must be live and not at a dialog. A message of anybody else
 *    is a newer record and ends the break.
 * 3. One break gets at most one message. Only a certain non-delivery is
 *    repeated; an unclear one, or silence for 3 minutes, is given up.
 *
 * The service keeps no state of its own over a restart. The tries are counted
 * from the transcript, and whether a break already had its message is read from
 * `message_origins`, where every delivery is recorded before it is typed.
 * Its shape (module state, `deps`, start, test reset) follows `usage-limit-hold.ts`.
 */
import { connectionBreakSentence, type ConnectionBreakEntry, type ConnectionBreakReason, type ConnectionBreakSnapshot } from '@overdeck/contracts';

import { emitActivityEntryOnce, type ActivityEmitOutcome } from '../../../lib/activity-logger.js';
import { getIssuePause } from '../../../lib/agents/agent-state.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import {
  CONNECTION_BREAK_CONTINUE_TEXT,
  MAX_CONNECTION_BREAK_TRIES,
  isConnectionBreakCovered,
  readAgentConnection,
  readConnection,
  type ConnectionReading,
} from '../../../lib/agents/connection-break.js';
import { isAlive } from '../../../lib/agents/liveness.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { hasDefaultRoute } from '../../../lib/network/data-mode.js';
import { isHostResting, networkFetch } from '../../../lib/network/outbound.js';
import { isStartHeld } from '../../../lib/network/start-hold.js';
import { isDeaconGloballyPaused } from '../../../lib/overdeck/control-settings.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { lastSentAt, recordMessageOrigin } from '../../../lib/overdeck/message-origins.js';
import { operatorNeverWrote } from '../../../lib/overdeck/conversation-wrote.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { holdResumeMode } from '../../../lib/usage-limit-hold.js';
import { deliverToAgent, deliverToConversation, type DeliveryResult } from './usage-limit-hold.js';
import { listLiveHoldAgents, listLiveHoldConversations, type LiveHoldAgent } from './usage-limit-hold-sources.js';

export const CONNECTION_BREAK_TICK_MS = 15_000;
/** How long after the newest error record the next message is due, by the tries that failed. */
export const TRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
/** The shared pause after a failed check or a message that ended in a new break. */
export const SHARED_PAUSES_MS: readonly number[] = [30_000, 60_000, 2 * 60_000, 5 * 60_000];
/** A session that shows no answer for this long after a message lets the next one have its turn. */
export const ANSWER_WAIT_MS = 3 * 60_000;
/** After a proof that the network answers, the next message needs no check for this long. */
export const NETWORK_PROOF_MS = 60_000;
/** An older break gets no message: nobody knows any more what the session was for. */
export const OLD_BREAK_MS = 24 * 60 * 60_000;
/** Certain non-deliveries for one break before it is given up. */
export const MAX_REFUSALS = 5;

const HOST = 'api.anthropic.com';
const CHECK_TIMEOUT_MS = 10_000;

export interface ConnectionBreakDeps {
  now: () => number;
  /** Both lists may throw, which skips the whole pass and keeps every entry. */
  listAgents: () => Promise<LiveHoldAgent[]>;
  listConversations: () => Promise<LegacyConversation[]>;
  readAgent: (agent: LiveHoldAgent) => Promise<ConnectionReading>;
  readConversation: (conv: LegacyConversation) => Promise<ConnectionReading>;
  operatorNeverWrote: (conv: LegacyConversation) => Promise<boolean>;
  isFrozen: () => boolean;
  isStartHeld: () => boolean;
  issuePaused: (issueId: string) => boolean;
  agentPaused: (agentId: string) => boolean;
  /** The session is live and does not wait at a dialog. */
  canType: (session: string) => Promise<boolean>;
  hasRoute: () => Promise<boolean>;
  hostResting: () => boolean;
  /** One small request; true when the host answered with any status. */
  networkAnswers: () => Promise<boolean>;
  deliverToAgent: (agentId: string, text: string, key: string) => Promise<DeliveryResult>;
  deliverToConversation: (name: string, text: string) => Promise<DeliveryResult>;
  /** When the continue message went to the session after `afterMs`, or null. Known over a restart. */
  sentAfter: (session: string, afterMs: number) => number | null;
  /** Records a message that may have been typed: a failed delivery removes its own record. */
  recordUnclear: (session: string) => void;
  announce: (entry: ConnectionBreakEntry) => Promise<ActivityEmitOutcome>;
}

async function headAnthropic(): Promise<boolean> {
  try {
    await networkFetch(`https://${HOST}/`, { method: 'HEAD', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) }, { lane: 'pulse' });
    return true;
  } catch {
    return false;
  }
}

/** One activity row for a session that was given up. The id keeps a restart from writing it again. */
function announceGivenUp(entry: ConnectionBreakEntry): Promise<ActivityEmitOutcome> {
  const link = entry.kind === 'conversation'
    ? `/conv/${encodeURIComponent(entry.id)}`
    : entry.issueId ? `/issues/${encodeURIComponent(entry.issueId)}` : undefined;
  return emitActivityEntryOnce({
    id: `connection-break:${entry.session}:${entry.since}`,
    source: 'dashboard',
    level: 'warn',
    audience: 'feed',
    message: `${entry.label}: ${connectionBreakSentence(entry)}`,
    ...(entry.issueId ? { issueId: entry.issueId } : {}),
    ...(link ? { link } : {}),
  });
}

const defaultDeps: ConnectionBreakDeps = {
  now: () => Date.now(),
  listAgents: listLiveHoldAgents,
  listConversations: listLiveHoldConversations,
  readAgent: (agent) => readAgentConnection(agent),
  readConversation: async (conv) => {
    const path = await resolveSessionFile(conv);
    return path ? readConnection(path) : { found: null, waiting: false };
  },
  operatorNeverWrote: async (conv) => operatorNeverWrote({ session: conv.tmuxSession, transcript: await resolveSessionFile(conv) }),
  isFrozen: isDeaconGloballyPaused,
  isStartHeld,
  issuePaused: (issueId) => getIssuePause(issueId).status !== 'unpaused',
  agentPaused: (agentId) => getAgentState(agentId)?.paused === true,
  canType: async (session) => {
    const verdict = await isAlive(session, { readHarness: () => 'claude-code' });
    return verdict.alive && verdict.backendState !== 'blocked';
  },
  hasRoute: hasDefaultRoute,
  hostResting: () => isHostResting(HOST),
  networkAnswers: headAnthropic,
  deliverToAgent: (agentId, text, key) => deliverToAgent(agentId, text, 'connection-break', key),
  deliverToConversation,
  sentAfter: (session, afterMs) => lastSentAt(session, CONNECTION_BREAK_CONTINUE_TEXT, afterMs),
  recordUnclear: (session) => void recordMessageOrigin({ session, text: CONNECTION_BREAK_CONTINUE_TEXT, origin: 'system', sender: null }),
  announce: announceGivenUp,
};

/** A live, covered session as one pass sees it. */
interface Subject {
  readonly session: string;
  readonly kind: 'agent' | 'conversation';
  readonly id: string;
  readonly label: string;
  readonly issueId: string | null;
  readonly role: string | null;
  readonly read: () => Promise<ConnectionReading>;
  /** Whether Overdeck may write to it. Asked only for a session with a break. */
  readonly goesOnByItself: () => Promise<boolean>;
}

interface Broken {
  readonly subject: Subject;
  readonly key: string;
  readonly atMs: number;
  readonly entry: ConnectionBreakEntry;
}

interface SharedState {
  entries: ConnectionBreakEntry[];
  /** The one message that is under way. */
  sent: { session: string; key: string; atMs: number } | null;
  /** Failed checks and failed messages in a row, and until when nothing is asked or sent. */
  failures: number;
  pausedUntilMs: number;
  networkProvenAtMs: number;
  offline: boolean;
  routeGone: boolean;
  /** Breaks that already had their message without an answer, by key. */
  unanswered: Set<string>;
  refusals: Map<string, number>;
  announced: Set<string>;
}

const freshState = (): SharedState => ({
  entries: [], sent: null, failures: 0, pausedUntilMs: 0, networkProvenAtMs: -Infinity, offline: false, routeGone: false,
  unanswered: new Set(), refusals: new Map(), announced: new Set(),
});

let deps: ConnectionBreakDeps = defaultDeps;
let state = freshState();
let timer: ReturnType<typeof setInterval> | null = null;
let passing: Promise<void> | null = null;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function agentSubject(agent: LiveHoldAgent): Subject {
  return {
    session: agent.id, kind: 'agent', id: agent.id, issueId: agent.issueId, role: agent.role,
    label: [agent.issueId ?? agent.id, agent.role].filter(Boolean).join(' '),
    read: () => deps.readAgent(agent),
    goesOnByItself: async () => true,
  };
}

function conversationSubject(conv: LegacyConversation): Subject {
  return {
    session: conv.tmuxSession, kind: 'conversation', id: conv.name, issueId: conv.issueId, role: null,
    label: conv.title || conv.name,
    read: () => deps.readConversation(conv),
    goesOnByItself: async () => {
      if (holdResumeMode({ kind: 'conversation', tmuxSession: conv.tmuxSession, laneKey: conv.laneKey ?? null }) === 'auto') return true;
      // In doubt the conversation is the operator's.
      return conv.startedBy === 'agent' && await deps.operatorNeverWrote(conv).catch(() => false);
    },
  };
}

async function listSubjects(): Promise<Subject[]> {
  const [agents, conversations] = await Promise.all([deps.listAgents(), deps.listConversations()]);
  // The sequencer has a conversation row too, on the same session: the agent is the entry.
  const agentSessions = new Set(agents.map((agent) => agent.id));
  return [
    ...agents.filter((agent) => isConnectionBreakCovered(agent.harness, agent.model)).map(agentSubject),
    ...conversations.filter((conv) => !agentSessions.has(conv.tmuxSession) && isConnectionBreakCovered(conv.harness, conv.model)).map(conversationSubject),
  ];
}

function isHeld(subject: Subject): boolean {
  return deps.isFrozen() || deps.isStartHeld()
    || (subject.issueId !== null && deps.issuePaused(subject.issueId))
    || (subject.kind === 'agent' && deps.agentPaused(subject.id));
}

function gaveUpReason(key: string, atMs: number, tries: number): ConnectionBreakReason | null {
  if (deps.now() - atMs > OLD_BREAK_MS) return 'old';
  if (tries >= MAX_CONNECTION_BREAK_TRIES) return 'tries';
  return state.unanswered.has(key) || (state.refusals.get(key) ?? 0) >= MAX_REFUSALS ? 'unanswered' : null;
}

async function brokenOf(subject: Subject, found: NonNullable<ConnectionReading['found']>): Promise<Broken> {
  const { key, at, tries } = found;
  const parsed = Date.parse(at);
  const atMs = Number.isNaN(parsed) ? deps.now() : parsed;
  const auto = await subject.goesOnByItself();
  const reason = auto ? gaveUpReason(key, atMs, tries) : null;
  const { session, id, kind, label, issueId, role } = subject;
  const entry: ConnectionBreakEntry = {
    session, id, kind, label, issueId, role, since: at, tries, reason,
    state: !auto ? 'operator' : reason ? 'gave-up' : isHeld(subject) ? 'held' : state.offline ? 'offline' : 'continuing',
  };
  return { subject, key, atMs, entry };
}

function pauseAll(): void {
  state.pausedUntilMs = deps.now() + SHARED_PAUSES_MS[Math.min(state.failures, SHARED_PAUSES_MS.length - 1)]!;
  state.failures += 1;
}

function networkProven(): void {
  Object.assign(state, { failures: 0, pausedUntilMs: 0, offline: false, networkProvenAtMs: deps.now() });
}

/** Takes over a message that an earlier process sent for a break that is still the newest record. */
function recallSent(readings: ReadonlyMap<string, ConnectionReading>): void {
  for (const [session, { found }] of readings) {
    if (!found || state.sent?.key === found.key || state.unanswered.has(found.key)) continue;
    const atMs = deps.sentAfter(session, Date.parse(found.at));
    if (atMs === null) continue;
    if (deps.now() - atMs >= ANSWER_WAIT_MS) state.unanswered.add(found.key);
    else state.sent ??= { session, key: found.key, atMs };
  }
}

/** Looks what became of the message under way. True when the next session may have its turn. */
function settleSent(readings: ReadonlyMap<string, ConnectionReading>): boolean {
  const { sent } = state;
  if (!sent) return true;
  const reading = readings.get(sent.session);
  const sameBreak = reading?.found?.key === sent.key;
  if (reading && (sameBreak || reading.waiting)) {
    if (deps.now() - sent.atMs < ANSWER_WAIT_MS) return false;
    if (sameBreak) state.unanswered.add(sent.key);
  } else if (reading?.found) {
    pauseAll();
    state.networkProvenAtMs = -Infinity;
  } else if (reading) {
    networkProven();
  }
  state.sent = null;
  return true;
}

/** Whether a message may go out now. Asks the network at most once, and only when no pause runs. */
async function networkReady(): Promise<boolean> {
  if (!await deps.hasRoute()) {
    Object.assign(state, { offline: true, routeGone: true });
    return false;
  }
  if (state.routeGone) Object.assign(state, { routeGone: false, failures: 0, pausedUntilMs: 0 });
  if (deps.now() < state.pausedUntilMs) return false;
  if (deps.now() - state.networkProvenAtMs < NETWORK_PROOF_MS) return true;
  if (deps.hostResting() || !await deps.networkAnswers()) {
    state.offline = true;
    pauseAll();
    return false;
  }
  Object.assign(state, { offline: false, networkProvenAtMs: deps.now() });
  return true;
}

const goesOn = ({ entry }: Broken): boolean => entry.state === 'continuing' || entry.state === 'offline';

/** Types the continue message, unless something changed since the pass began. False when nothing was tried. */
async function send({ subject, key, atMs }: Broken): Promise<boolean> {
  if (deps.sentAfter(subject.session, atMs) !== null) return false;
  // The network check can take 10 s: a pause or a message of the operator in that time counts.
  const { found } = await subject.read();
  if (found?.key !== key || !goesOn(await brokenOf(subject, found)) || !await deps.canType(subject.session)) return false;
  state.sent = { session: subject.session, key, atMs: deps.now() };
  const delivered = await (subject.kind === 'agent'
    ? deps.deliverToAgent(subject.id, CONNECTION_BREAK_CONTINUE_TEXT, `connection-break:${key}`)
    : deps.deliverToConversation(subject.id, CONNECTION_BREAK_CONTINUE_TEXT)
  ).catch((error: unknown): DeliveryResult => ({ ok: false, knownNotDelivered: false, error: errorText(error) }));
  if (delivered.ok) return true;
  console.warn(`[connection-break] ${subject.session} not continued: ${delivered.error ?? 'no reason given'}`);
  state.sent = null;
  if (delivered.knownNotDelivered) {
    state.refusals.set(key, (state.refusals.get(key) ?? 0) + 1);
    pauseAll();
  } else {
    state.unanswered.add(key);
    deps.recordUnclear(subject.session);
  }
  return true;
}

function forgetEnded(keys: ReadonlySet<string>): void {
  for (const key of state.unanswered) if (!keys.has(key)) state.unanswered.delete(key);
  for (const key of state.refusals.keys()) if (!keys.has(key)) state.refusals.delete(key);
  for (const key of state.announced) if (!keys.has(key)) state.announced.delete(key);
}

async function pass(): Promise<void> {
  const subjects = await listSubjects();
  const readings = new Map<string, ConnectionReading>();
  // One after the other: an unchanged transcript costs one stat, and nothing here is urgent.
  for (const subject of subjects) readings.set(subject.session, await subject.read().catch(() => ({ found: null, waiting: false })));
  recallSent(readings);
  const free = settleSent(readings);

  const collect = async (): Promise<Broken[]> => {
    const broken: Broken[] = [];
    for (const subject of subjects) {
      const found = readings.get(subject.session)?.found;
      if (found) broken.push(await brokenOf(subject, found));
    }
    return broken.sort((a, b) => a.atMs - b.atMs);
  };

  let broken = await collect();
  const due = broken.filter((candidate) => goesOn(candidate) && deps.now() >= candidate.atMs + TRY_DELAYS_MS[candidate.entry.tries]!);
  if (free && due.length > 0) {
    for (const next of due) {
      // One that waits at a dialog holds nobody up, and costs no network check.
      if (!await deps.canType(next.subject.session)) continue;
      if (!await networkReady() || await send(next)) break;
    }
    broken = await collect(); // the check or the delivery can change what the rows say
  }
  if (broken.length === 0) state.offline = false;

  state.entries = broken.map(({ entry }) => entry);
  forgetEnded(new Set(broken.map(({ key }) => key)));
  for (const { entry, key } of broken) {
    if (entry.state !== 'gave-up' || state.announced.has(key)) continue;
    if (await deps.announce(entry) !== 'failed') state.announced.add(key);
  }
}

/** One pass; a pass that still runs is not overlapped. */
export function runConnectionBreakPass(): Promise<void> {
  passing ??= pass()
    .catch((error: unknown) => console.warn(`[connection-break] pass skipped: ${errorText(error)}`))
    .finally(() => { passing = null; });
  return passing;
}

/** The sessions whose connection broke, for the rows and "Needs you". */
export function getConnectionBreakSnapshot(): ConnectionBreakSnapshot {
  return { entries: state.entries };
}

export function startConnectionBreaks(): boolean {
  if (isPeerDashboardProcess() || timer) return false;
  void runConnectionBreakPass();
  timer = setInterval(() => void runConnectionBreakPass(), CONNECTION_BREAK_TICK_MS);
  timer.unref?.();
  return true;
}

/** Test seam: forget all state, as a restart does, and set the deps. */
export function _resetConnectionBreaksForTests(overrides: Partial<ConnectionBreakDeps> = {}): void {
  if (timer) clearInterval(timer);
  timer = null;
  passing = null;
  state = freshState();
  deps = { ...defaultDeps, ...overrides };
}
