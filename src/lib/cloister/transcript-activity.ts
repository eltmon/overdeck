/**
 * PAN-7338: what a session was doing, read from its transcript: when the model
 * worked, when a tool ran and when a gate command ran.
 *
 * One reader per harness turns a line into events, and one fold turns events
 * into intervals, so every harness gets the same rules:
 *
 * - A model event while no call is open gives a model interval from the event
 *   before it, unless that is more than 10 minutes: such a gap is a usage
 *   limit or a sleeping session, not work.
 * - A result closes its call and gives an interval of the call's kind. Waiting
 *   (sleep, `pan ci wait`, a question to the operator, a subagent) gives none.
 * - Input from outside closes all open calls without an interval.
 * - Claude Code answers a background command at once and reports its end later
 *   in a task notification, also when it moved the command to the background
 *   by itself. A gate is therefore remembered after its result, and the
 *   notification gives the interval from the call to its end.
 *
 * It reads whole files. The dashboard runs it on its database worker only.
 */
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

import { claudeSessionDirForTranscript, listClaudeSessionSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import type { TranscriptCandidateKind } from '../session-history.js';
import type { Interval } from './delivery-timeline-steps.js';

export interface TranscriptActivityQuery {
  path: string;
  kind: TranscriptCandidateKind;
  /** Count only what was done on this branch; null = count everything. */
  branch: string | null;
  sinceMs: number;
  untilMs: number;
}

export interface TranscriptActivity {
  /** First matching record at or after sinceMs; null = none in the window. */
  firstAt: number | null;
  /** Last matching record at or before untilMs; null = none in the window. */
  lastAt: number | null;
  model: Interval[];
  tool: Interval[];
  gateCommand: Interval[];
  /** A matching record ran a gate that uses the admission queue. */
  queuedGate: boolean;
  /** Distinct cwd values of the matching records, at most 20. */
  folders: string[];
}

const MAX_MODEL_GAP_MS = 10 * 60_000;
const MAX_FOLDERS = 20;

/** Vitest, Playwright, tsc, ESLint and the project's build script (PAN-7371; rows recorded before it count a build as a tool). */
const GATE_COMMAND = /(?:^|[;&|(\n]\s*|\bnpx\s+(?:--\S+\s+)*|\bbunx\s+|\/\.bin\/)(?:vitest|playwright\s+test|tsc|eslint)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|build)\b|\bscripts\/(?:gate|tsc)-admitted\.mjs\b/;
const WAIT_COMMAND = /(?:^|[;&|(\n]\s*|\bdo\s+)sleep\s+\S|\bpan\s+(?:pr|ci|worker|lane)\s+wait\b|\bgh\s+event\s+listen\b/;
/** The gates that enter the admission queue; ESLint and a build do not. */
const QUEUED_GATE = /\b(?:vitest|playwright\s+test|tsc)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck)\b|\bscripts\/(?:gate|tsc)-admitted\.mjs\b/;
/** Agent and Task: the subagent's own transcript is read, so the parent's call is not a tool. */
const WAIT_TOOL = /^(?:AskUserQuestion|ExitPlanMode|Agent|Task|TaskOutput|Monitor|ScheduleWakeup)$|(?:^|_)wait(?:_|$)|ask_operator$/;

type CallKind = 'gateCommand' | 'wait' | 'tool';

function callKind(name: string, command: string): CallKind {
  if (GATE_COMMAND.test(command)) return 'gateCommand';
  return WAIT_COMMAND.test(command) || WAIT_TOOL.test(name) ? 'wait' : 'tool';
}

type ActivityEvent =
  | { type: 'model' }
  | { type: 'call'; id: string; name: string; command: string }
  | { type: 'result'; id: string }
  | { type: 'input' }
  /** The background call with this id ended. It says nothing about the model. */
  | { type: 'ended'; id: string };

interface ActivityRecord {
  at: number;
  branch: string | null;
  folder: string | null;
  events: ActivityEvent[];
}

/** Reads one parsed line; null when it holds no event. A reader may keep state for its file. */
type RecordReader = (entry: Record<string, unknown>) => ActivityRecord | null;
interface TranscriptReader {
  /** One of these is in every line the reader needs, so the others are not parsed. */
  markers: readonly string[];
  create: () => RecordReader;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const NOTIFIED_CALL = /<tool-use-id>([^<]+)<\/tool-use-id>/g;
const endedCalls = (content: string): ActivityEvent[] =>
  [...content.matchAll(NOTIFIED_CALL)].map((match) => ({ type: 'ended', id: match[1]!.trim() }));

function claudeEvents(entry: Record<string, unknown>): ActivityEvent[] {
  if (entry.type === 'queue-operation') return entry.operation === 'enqueue' ? endedCalls(text(entry.content)) : [];
  const message = recordOf(entry.message);
  const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
  if (entry.type === 'assistant') {
    // The harness wrote it, for example at a usage limit.
    if (message.model === '<synthetic>') return [{ type: 'input' }];
    return [
      { type: 'model' },
      ...blocks.filter((block) => block.type === 'tool_use').map((block): ActivityEvent => ({
        type: 'call', id: text(block.id), name: text(block.name), command: text(recordOf(block.input).command),
      })),
    ];
  }
  if (entry.type !== 'user') return [];
  const results = blocks.filter((block) => block.type === 'tool_result');
  if (results.length > 0) return results.map((block) => ({ type: 'result', id: text(block.tool_use_id) }));
  const said = text(message.content) || blocks.map((block) => text(block.text)).join('\n');
  return [...endedCalls(said), { type: 'input' }];
}

/** `cmd` or `command` of JSON arguments; else the raw text, as for the JavaScript of the `exec` tool. */
function codexCommand(payload: Record<string, unknown>): string {
  const raw = text(payload.arguments) || text(payload.input);
  try {
    const args = recordOf(JSON.parse(text(payload.arguments)));
    return text(args.cmd) || text(args.command) || raw;
  } catch {
    return raw;
  }
}

function codexEvents(type: unknown, payload: Record<string, unknown>): ActivityEvent[] {
  if (type === 'event_msg') {
    const input = payload.type === 'task_started' || payload.type === 'user_message'
      || (payload.type === 'item_completed' && recordOf(payload.item).type === 'UserMessage');
    return input ? [{ type: 'input' }] : [];
  }
  if (type !== 'response_item') return [];
  switch (payload.type) {
    case 'reasoning':
      return [{ type: 'model' }];
    case 'message':
      return payload.role === 'assistant' ? [{ type: 'model' }] : [];
    case 'function_call':
    case 'custom_tool_call':
      return [
        { type: 'model' },
        { type: 'call', id: text(payload.call_id), name: text(payload.name), command: codexCommand(payload) },
      ];
    case 'function_call_output':
    case 'custom_tool_call_output':
      return [{ type: 'result', id: text(payload.call_id) }];
    default:
      return [];
  }
}

const READERS: Partial<Record<TranscriptCandidateKind, TranscriptReader>> = {
  claude: {
    markers: ['"type":"assistant"', '"type":"user"', '"type":"queue-operation"'],
    create: () => (entry) => {
      const events = claudeEvents(entry);
      return events.length === 0 ? null : {
        at: Date.parse(text(entry.timestamp)),
        branch: text(entry.gitBranch) || null,
        folder: text(entry.cwd) || null,
        events,
      };
    },
  },
  codex: {
    markers: ['"type":"response_item"', '"type":"event_msg"', '"type":"session_meta"', '"type":"turn_context"'],
    create: () => {
      let branch: string | null = null;
      let folder: string | null = null;
      return (entry) => {
        const payload = recordOf(entry.payload);
        if (entry.type === 'session_meta') branch = text(recordOf(payload.git).branch) || null;
        if (entry.type === 'turn_context') folder = text(payload.cwd) || folder;
        const events = codexEvents(entry.type, payload);
        return events.length === 0 ? null : { at: Date.parse(text(entry.timestamp)), branch, folder, events };
      };
    },
  },
};

export function hasTranscriptReader(kind: TranscriptCandidateKind): boolean {
  return READERS[kind] !== undefined;
}

const emptyActivity = (): TranscriptActivity =>
  ({ firstAt: null, lastAt: null, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [] });

function addFolder(folders: string[], folder: string): void {
  if (folders.length < MAX_FOLDERS && !folders.includes(folder)) folders.push(folder);
}

/** Folds the records of one file, in time order, into `activity`. */
function createFold(query: TranscriptActivityQuery, activity: TranscriptActivity): (record: ActivityRecord) => void {
  interface OpenCall { at: number; kind: CallKind; counts: boolean }
  const open = new Map<string, OpenCall>();
  /** Gate calls whose end may still come as a notification. */
  const gates = new Map<string, OpenCall>();
  let previousAt: number | null = null;

  return ({ at, branch, folder, events }) => {
    if (!(at >= query.sinceMs && at <= query.untilMs)) return;
    // A queue record names no branch and is no activity of its own.
    const counts = (query.branch === null || branch === query.branch) && events.some((event) => event.type !== 'ended');
    if (counts) {
      activity.firstAt = Math.min(activity.firstAt ?? at, at);
      activity.lastAt = Math.max(activity.lastAt ?? at, at);
      if (folder) addFolder(activity.folders, folder);
    }
    for (const event of events) {
      if (event.type === 'ended') {
        const gate = gates.get(event.id);
        if (gate?.counts) activity.gateCommand.push([gate.at, at]);
        gates.delete(event.id);
        continue;
      }
      if (event.type === 'model') {
        if (counts && open.size === 0 && previousAt !== null && at > previousAt && at - previousAt <= MAX_MODEL_GAP_MS) {
          activity.model.push([previousAt, at]);
        }
      } else if (event.type === 'call') {
        const call: OpenCall = { at, kind: callKind(event.name, event.command), counts };
        open.set(event.id, call);
        if (call.kind === 'gateCommand') {
          gates.set(event.id, call);
          if (counts && QUEUED_GATE.test(event.command)) activity.queuedGate = true;
        }
      } else if (event.type === 'result') {
        const call = open.get(event.id);
        open.delete(event.id);
        if (call?.counts && call.kind !== 'wait') activity[call.kind].push([call.at, at]);
      } else {
        open.clear();
      }
      previousAt = at;
    }
  };
}

/** Read one file into `activity`; false when it cannot be read. */
async function readFileInto(reader: TranscriptReader, query: TranscriptActivityQuery, activity: TranscriptActivity): Promise<boolean> {
  const read = reader.create();
  const fold = createFold(query, activity);
  const stream = createReadStream(query.path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  // readline does not forward a stream error, so without this a missing file never ends the loop.
  let failed = false;
  stream.once('error', () => { failed = true; lines.close(); });
  try {
    for await (const line of lines) {
      if (!reader.markers.some((marker) => line.includes(marker))) continue;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      const record = isRecord(entry) ? read(entry) : null;
      if (record) fold(record);
    }
  } catch {
    failed = true;
  } finally {
    lines.close();
    stream.destroy();
  }
  return !failed;
}

/** Null when the file is missing or unreadable, or its harness has no reader. Includes the session's subagent transcripts. */
export async function readTranscriptActivity(query: TranscriptActivityQuery): Promise<TranscriptActivity | null> {
  const reader = READERS[query.kind];
  if (!reader) return null;
  const activity = emptyActivity();
  const sessionDir = claudeSessionDirForTranscript(query.path, basename(query.path, '.jsonl'));
  const subagents = sessionDir ? listClaudeSessionSubagentTranscripts(sessionDir).transcripts : [];
  for (const path of [query.path, ...subagents]) {
    if (!await readFileInto(reader, { ...query, path }, activity)) return null;
  }
  return activity;
}
