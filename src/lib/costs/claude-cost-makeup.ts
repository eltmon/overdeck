/**
 * Add the costs that no recorder wrote (PAN-7830).
 *
 * The npm packages from 0.97.0 to 0.102.1 had no recorder for Claude Code (PAN-7828). The transcripts still have the
 * figures, until Claude Code deletes them after 30 days. The correction (claude-cost-correction.ts) leaves a session
 * without any row alone, because Overdeck may not know it. This step is only for sessions that Overdeck itself
 * registered, from the day of 0.97.0 until this step ran for the first time on this machine: a later session has its
 * recorder. It ends for good when none of them is left.
 *
 * The oldest session goes first: its transcript is deleted first, and a fork, which repeats the requests of its parent,
 * comes after it. Runs in the database worker, beside the recorder: see recordCostEventsOnce.
 */
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { getSetting, setSetting } from '../overdeck/control-settings.js';
import { createCostWritePacer, recordCostEventsOnce, type CostWritePacer } from '../overdeck/cost-batch.js';
import { costArchivePath, getOverdeckDatabase } from '../overdeck/infra.js';
import { claudeProjectsRoot, listClaudeSessionSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import { reconcileClaudeTranscriptFile } from './claude-transcript-file.js';
import { buildSessionIndex, claudeSessionContext, issueOfClaudeProjectDir, toOverdeckCostEvent, type SessionMapping } from './reconciler.js';

/** The day on which 0.97.0 came out. */
const FIRST_DAY_MS = Date.UTC(2026, 11, 19);
/** A transcript that changed more recently belongs to a session at work, which has its own recorder. */
const SETTLED_MS = 60 * 60 * 1000;
const STATE_KEY = 'claude_cost_makeup';

/** What the machine remembers: one row in app_settings. */
interface MakeupState {
  /** Sessions that were registered later are not looked at. */
  until: number;
  done: boolean;
  /** The day of the earliest cost that was added, or null. */
  since: string | null;
  sessions: number;
  requests: number;
  usd: number;
  /** Sessions that were started and not finished: a part of them may have rows, so nothing else would choose them again. */
  open: string[];
}

export interface ClaudeCostMakeupResult {
  done: boolean;
  /** Sessions left because `maxMs` was over. */
  remaining: number;
  /** Sessions whose transcript changed in the last hour. */
  waiting: number;
  sessions: number;
  requests: number;
  addedUsd: number;
  errors: Array<{ path: string; error: string }>;
}

interface Transcript { path: string; subagent: boolean }
interface Session { id: string; registeredAt: number; projectDir: string; transcripts: Transcript[]; changedAt: number }

function readState(): MakeupState | null {
  const text = getSetting(STATE_KEY);
  return text === null ? null : JSON.parse(text) as MakeupState;
}

/** The earliest day of what was added, for the cost view; null when nothing was. */
export function costsMadeUpSince(): string | null {
  return readState()?.since ?? null;
}

/** When Overdeck registered each session: in the index of an agent, or as the file of a conversation. */
function registrations(index: Map<string, SessionMapping>): Map<string, number> {
  const times = new Map<string, number>();
  const add = (id: string, at: number) => {
    if (Number.isFinite(at)) times.set(id, Math.min(at, times.get(id) ?? Infinity));
  };
  for (const [id, { registeredAt }] of index) add(id, Date.parse(registeredAt ?? ''));
  const files = getOverdeckDatabase()
    .prepare("SELECT locator, MIN(created_at) AS at FROM conversation_files WHERE harness = 'claude-code' GROUP BY locator")
    .all() as Array<{ locator: string; at: number }>;
  for (const { locator, at } of files) add(locator, at);
  return times;
}

/** The registered sessions without a figure that still have a transcript, the oldest first. */
function chooseSessions(index: Map<string, SessionMapping>, state: MakeupState, errors: ClaudeCostMakeupResult['errors']): Session[] {
  // memory-extraction rows carry the id of the session they describe.
  const hasRow = getOverdeckDatabase()
    .prepare("SELECT 1 FROM cost_events WHERE session_id = ? AND COALESCE(session_type, '') <> 'memory-extraction' LIMIT 1");
  const wanted = new Map([...registrations(index)].filter(([id, at]) => at >= FIRST_DAY_MS && at <= state.until
    && (state.open.includes(id) || hasRow.get(id) === undefined)));
  if (wanted.size === 0) return [];

  const root = claudeProjectsRoot(process.env.HOME || homedir());
  const found = new Map<string, Session>();
  const add = (id: string, projectDir: string, path: string, subagent: boolean) => {
    const changedAt = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (changedAt === undefined) return; // deleted since it was listed
    const session = found.get(id) ?? { id, registeredAt: wanted.get(id)!, projectDir, transcripts: [], changedAt: 0 };
    session.transcripts.push({ path, subagent });
    session.changedAt = Math.max(session.changedAt, changedAt);
    found.set(id, session);
  };
  for (const projectDir of namesIn(root)) {
    for (const name of namesIn(join(root, projectDir))) {
      const id = name.replace(/\.jsonl$/, '');
      if (!wanted.has(id)) continue;
      const path = join(root, projectDir, name);
      if (name !== id) {
        add(id, projectDir, path, false);
      } else {
        const subagents = listClaudeSessionSubagentTranscripts(path);
        errors.push(...subagents.errors);
        for (const transcript of subagents.transcripts) add(id, projectDir, transcript, true);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.registeredAt - b.registeredAt || a.id.localeCompare(b.id));
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return []; // no folder, or a file beside the folders
  }
}

async function addSession(session: Session, index: Map<string, SessionMapping>, state: MakeupState, pacer: CostWritePacer, errors: ClaudeCostMakeupResult['errors']): Promise<void> {
  // The main transcript first, so that a request which a subagent repeats counts for the session.
  for (const { path, subagent } of session.transcripts.sort((a, b) => Number(a.subagent) - Number(b.subagent))) {
    let withoutId = 0;
    const outcome = await reconcileClaudeTranscriptFile(path, () => ({
      ...claudeSessionContext(index, session.id, issueOfClaudeProjectDir(session.projectDir), subagent ? 'unattributed-subagent' : 'unattributed'),
      messageIdFallback: subagent ? true : 'main',
    }), {
      record: async (found) => {
        const events = found.filter((event) => event.requestId);
        withoutId += found.length - events.length;
        const isNew = await recordCostEventsOnce(getOverdeckDatabase(), costArchivePath(), events.map((event) => toOverdeckCostEvent(event, `reconciler:${path}`)), pacer);
        const added = events.filter((_event, i) => isNew[i]);
        state.requests += added.length;
        for (const { ts, cost } of added) {
          state.usd += cost;
          if (state.since === null || ts < state.since) state.since = ts;
        }
        return { inserted: added.length, duplicates: events.length - added.length, earliestEventTs: null, latestEventTs: null };
      },
    });
    if (withoutId > 0) errors.push({ path, error: `${withoutId} request(s) have no id and were left out` });
    if (outcome.oversizedLines > 0) errors.push({ path, error: `skipped ${outcome.oversizedLines} line(s) that are too long to read` });
  }
}

/** Adds as many sessions as fit in `maxMs`, at least one; a started session is always finished. */
export async function makeUpClaudeCosts(opts: { maxMs: number; now?: () => number }): Promise<ClaudeCostMakeupResult> {
  const now = opts.now ?? Date.now;
  const start = now();
  const state = readState() ?? { until: start, done: false, since: null, sessions: 0, requests: 0, usd: 0, open: [] };
  const before = { sessions: state.sessions, requests: state.requests, usd: state.usd };
  const errors: ClaudeCostMakeupResult['errors'] = [];
  const save = (change: Partial<MakeupState>) => setSetting(STATE_KEY, JSON.stringify(Object.assign(state, change)));
  let remaining = 0;
  let waiting = 0;
  let failed = false;

  if (!state.done) {
    save({});
    const index = buildSessionIndex();
    const chosen = chooseSessions(index, state, errors);
    const sessions = chosen.filter((session) => start - session.changedAt >= SETTLED_MS);
    waiting = chosen.length - sessions.length;
    failed = errors.length > 0; // a folder that could not be read
    const pacer = createCostWritePacer();
    for (const [i, session] of sessions.entries()) {
      if (i > 0 && now() - start >= opts.maxMs) {
        remaining = sessions.length - i;
        break;
      }
      const requests = state.requests;
      const others = state.open.filter((id) => id !== session.id);
      save({ open: [...others, session.id] });
      try {
        await addSession(session, index, state, pacer, errors);
        save({ open: others, sessions: state.sessions + (state.requests > requests ? 1 : 0) });
      } catch (err) {
        failed = true; // and it stays open for a later run
        errors.push({ path: session.transcripts[0]!.path, error: err instanceof Error ? err.message : String(err) });
        save({});
      }
    }
    if (remaining === 0 && waiting === 0 && !failed) save({ done: true });
  }
  return {
    done: state.done, remaining, waiting, errors,
    sessions: state.sessions - before.sessions, requests: state.requests - before.requests, addedUsd: state.usd - before.usd,
  };
}
