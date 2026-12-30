/**
 * PAN-8087: the two questions of the scratch sweep (`agent-tmp-sweep.ts`) about closed issues.
 *
 * 1. {@link closedIssueSessions}: which sessions belong to an issue that the dashboard holds as closed. A session belongs
 *    to every agent whose `sessions.json` names it, and all of them must have the same issue in `state.json`. One owner
 *    without an issue, such as a conversation, leaves the session out. This chooses candidates and asks no tracker.
 * 2. {@link closeQuestions}: whether the tracker says that an issue was closed at least a day ago. The tracker decides.
 */
import { AGENT_TMP_CLOSED_ISSUE_RETENTION_DAYS } from '../agent-tmpdir.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { decisionRead } from '../github-state/decision-read.js';
import { trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import type { LiveTrackerIssue } from './issue-closed.js';
import type { IssueStates } from './issue-state-index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WAIT_MS = AGENT_TMP_CLOSED_ISSUE_RETENTION_DAYS * DAY_MS;
/** How long the answer that a close is due counts, so that it is fresh when a folder goes. */
const DUE_ANSWER_MS = 10 * 60 * 1000;
const QUESTIONS_PER_PASS = 50;
const SESSIONS_READ_CONCURRENCY = 16;

export interface ClosedIssueScratchDeps {
  /** Every agent that has an issue: agent ID to issue ID. */
  agentIssues(): Promise<ReadonlyMap<string, string>>;
  /** The states that the dashboard holds, by upper-case issue ID; null when it does not answer. */
  issueStates(issueIds: readonly string[]): Promise<IssueStates | null>;
  /** Asks the tracker. */
  readIssue(issueId: string): Promise<LiveTrackerIssue>;
  /** Every folder in `agents/`, also those without an issue. */
  listAgentFolders(): Promise<string[]>;
  /** The text of `sessions.json`, or null without one. */
  readSessionsIndex(agentId: string): Promise<string | null>;
  now(): number;
  log(message: string): void;
}

/** The session ids in the text of an append-only `sessions.json`. */
export function sessionIdsIn(text: string | null): Set<string> {
  const ids = new Set<string>();
  for (const line of text?.split('\n') ?? []) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { sessionId?: unknown };
      if (typeof parsed.sessionId === 'string') ids.add(parsed.sessionId);
    } catch {
      continue;
    }
  }
  return ids;
}

export interface ClosedIssueSession { issueId: string; agentIds: string[] }

/** By session ID. Empty when something cannot be read, because an unknown owner could be a conversation. */
export async function closedIssueSessions(deps: ClosedIssueScratchDeps): Promise<Map<string, ClosedIssueSession>> {
  try {
    const issueOf = new Map([...await deps.agentIssues()].map(([agentId, issueId]) => [agentId, issueId.trim().toUpperCase()]));
    if (issueOf.size === 0) return new Map();
    const states = await deps.issueStates([...new Set(issueOf.values())]);
    if (states === null) throw new Error('the dashboard did not give the states of the issues');
    if (![...states.values()].includes('closed')) return new Map();

    /** `issueId` is null as soon as the owners do not have one issue in common. */
    const owners = new Map<string, { issueId: string | null; agentIds: string[] }>();
    await withConcurrencyLimit((await deps.listAgentFolders()).map((agentId) => async (): Promise<void> => {
      const issueId = issueOf.get(agentId) ?? null;
      for (const sessionId of sessionIdsIn(await deps.readSessionsIndex(agentId))) {
        const known = owners.get(sessionId);
        if (!known) owners.set(sessionId, { issueId, agentIds: [agentId] });
        else {
          known.agentIds.push(agentId);
          if (known.issueId !== issueId) known.issueId = null;
        }
      }
    }), SESSIONS_READ_CONCURRENCY);

    const sessions = new Map<string, ClosedIssueSession>();
    for (const [sessionId, { issueId, agentIds }] of owners) {
      if (issueId !== null && states.get(issueId) === 'closed') sessions.set(sessionId, { issueId, agentIds });
    }
    return sessions;
  } catch (error) {
    deps.log(`Agent tmp sweep: the folders of closed issues follow the other rules in this pass: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
}

/** What the tracker said. `closedAt` is null for an open issue, without a usable date, and after an unclear answer. */
export interface KnownClose { closedAt: number | null; askedAt: number }

/** Lives as long as the process. */
const processMemory = new Map<string, KnownClose>();

const askAgainAt = ({ closedAt, askedAt }: KnownClose): number =>
  closedAt === null ? askedAt + DAY_MS : Math.max(closedAt + WAIT_MS, askedAt + DUE_ANSWER_MS);

export interface CloseQuestions {
  isClosedForADay(issueId: string): Promise<boolean>;
  /** Leaves the issue alone for a day, as after an unclear answer. */
  rest(issueId: string): void;
}

/** The questions of one pass: at most {@link QUESTIONS_PER_PASS}, and none after the first that got no answer. */
export function closeQuestions(deps: Pick<ClosedIssueScratchDeps, 'readIssue' | 'now'>, memory: Map<string, KnownClose> = processMemory): CloseQuestions {
  let questionsLeft = QUESTIONS_PER_PASS;
  for (const [issueId, known] of memory) if (askAgainAt(known) <= deps.now()) memory.delete(issueId);

  const rest = (issueId: string): void => { memory.set(issueId, { closedAt: null, askedAt: deps.now() }); };

  async function ask(issueId: string): Promise<void> {
    questionsLeft--;
    try {
      const { state, closedAt } = await decisionRead({ kind: 'clean-up', subject: issueId }, () => deps.readIssue(issueId));
      const time = state === 'closed' && closedAt ? Date.parse(closedAt) : NaN;
      memory.set(issueId, { closedAt: Number.isNaN(time) ? null : time, askedAt: deps.now() });
    } catch (error) {
      // Not asked, or no answer: that says nothing about the issue, and the next one would get none either.
      if (trackerGaveNoAnswer(error)) questionsLeft = 0;
      else rest(issueId);
    }
  }

  return {
    rest,
    async isClosedForADay(issueId) {
      const known = memory.get(issueId);
      if (!known || askAgainAt(known) <= deps.now()) {
        memory.delete(issueId);
        if (questionsLeft <= 0) return false;
        await ask(issueId);
      }
      const closedAt = memory.get(issueId)?.closedAt ?? null;
      return closedAt !== null && deps.now() - closedAt >= WAIT_MS;
    },
  };
}
