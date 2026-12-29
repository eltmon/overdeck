/**
 * PAN-7963: the TypeScript control, the shipped reader's rules with less work per byte.
 *
 * - It reads bounded chunks into one buffer and looks for line ends in bytes.
 * - It decodes and parses only lines that hold a marker; the others never
 *   become strings.
 * - It applies a record to the fold directly, without a list of events.
 *
 * The shipped module exports only its reader, so the patterns and the fold are
 * copies; `control.check.mjs` holds them to the oracle. Nothing is kept from
 * one request to the next. Reads are synchronous: the reader has a worker of
 * its own, which runs one request at a time.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';

import { hasTranscriptReader } from '../../../src/lib/cloister/transcript-activity.ts';
import { claudeSessionDirForTranscript, listClaudeSessionSubagentTranscripts } from '../../../src/lib/runtimes/storage/claude-code.ts';
import { clock } from './metrics.mjs';

const CHUNK_BYTES = 256 * 1024;
const MAX_MODEL_GAP_MS = 10 * 60_000;
const MAX_FOLDERS = 20;
const LF = 10;
const CR = 13;

const GATE_COMMAND = /(?:^|[;&|(\n]\s*|\bnpx\s+(?:--\S+\s+)*|\bbunx\s+|\/\.bin\/)(?:vitest|playwright\s+test|tsc|eslint)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|build)\b|\bscripts\/(?:gate|tsc)-admitted\.mjs\b/;
const WAIT_COMMAND = /(?:^|[;&|(\n]\s*|\bdo\s+)sleep\s+\S|\bpan\s+(?:pr|ci|worker|lane)\s+wait\b|\bgh\s+event\s+listen\b/;
const QUEUED_GATE = /\b(?:vitest|playwright\s+test|tsc)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck)\b|\bscripts\/(?:gate|tsc)-admitted\.mjs\b/;
const WAIT_TOOL = /^(?:AskUserQuestion|ExitPlanMode|Agent|Task|TaskOutput|Monitor|ScheduleWakeup)$|(?:^|_)wait(?:_|$)|ask_operator$/;
const NOTIFIED_CALL = /<tool-use-id>([^<]+)<\/tool-use-id>/g;

/** Every marker of the shipped reader starts like this, so one search finds them all. */
const MARKER_START = Buffer.from('"type":"');
const MARKER_ENDS = {
  claude: ['assistant"', 'user"', 'queue-operation"'].map((text) => Buffer.from(text)),
  codex: ['response_item"', 'event_msg"', 'session_meta"', 'turn_context"'].map((text) => Buffer.from(text)),
};

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const recordOf = (value) => (isRecord(value) ? value : {});
const text = (value) => (typeof value === 'string' ? value : '');

function callKind(name, command) {
  if (GATE_COMMAND.test(command)) return 'gateCommand';
  return WAIT_COMMAND.test(command) || WAIT_TOOL.test(name) ? 'wait' : 'tool';
}

/** The rules of `createFold`, one method per kind of event. */
class Fold {
  open = new Map();
  gates = new Map();
  previousAt = null;
  at = 0;
  counts = false;

  constructor(query, activity) {
    this.query = query;
    this.activity = activity;
  }

  /** False when the record is outside the window. `active`: it holds more than ended calls. */
  begin(timestamp, branch, folder, active) {
    const at = Date.parse(text(timestamp));
    if (!(at >= this.query.sinceMs && at <= this.query.untilMs)) return false;
    this.at = at;
    this.counts = active && (this.query.branch === null || branch === this.query.branch);
    if (this.counts) {
      const { activity } = this;
      activity.firstAt = Math.min(activity.firstAt ?? at, at);
      activity.lastAt = Math.max(activity.lastAt ?? at, at);
      if (folder && activity.folders.length < MAX_FOLDERS && !activity.folders.includes(folder)) activity.folders.push(folder);
    }
    return true;
  }

  ended(content) {
    if (!content.includes('<tool-use-id>')) return;
    for (const match of content.matchAll(NOTIFIED_CALL)) {
      const id = match[1].trim();
      const gate = this.gates.get(id);
      if (gate?.counts) this.activity.gateCommand.push([gate.at, this.at]);
      this.gates.delete(id);
    }
  }

  model() {
    const { at, previousAt } = this;
    if (this.counts && this.open.size === 0 && previousAt !== null && at > previousAt && at - previousAt <= MAX_MODEL_GAP_MS) this.activity.model.push([previousAt, at]);
    this.previousAt = at;
  }

  call(id, name, command) {
    const call = { at: this.at, kind: callKind(name, command), counts: this.counts };
    this.open.set(id, call);
    if (call.kind === 'gateCommand') {
      this.gates.set(id, call);
      if (this.counts && QUEUED_GATE.test(command)) this.activity.queuedGate = true;
    }
    this.previousAt = this.at;
  }

  result(id) {
    const call = this.open.get(id);
    this.open.delete(id);
    if (call?.counts && call.kind !== 'wait') this.activity[call.kind].push([call.at, this.at]);
    this.previousAt = this.at;
  }

  input() {
    this.open.clear();
    this.previousAt = this.at;
  }
}

function claudeRecords(fold) {
  return (entry) => {
    if (entry.type === 'queue-operation') {
      if (entry.operation === 'enqueue' && fold.begin(entry.timestamp, null, null, false)) fold.ended(text(entry.content));
      return;
    }
    if (entry.type !== 'assistant' && entry.type !== 'user') return;
    if (!fold.begin(entry.timestamp, text(entry.gitBranch) || null, text(entry.cwd), true)) return;
    const message = recordOf(entry.message);
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (entry.type === 'assistant') {
      if (message.model === '<synthetic>') return void fold.input();
      fold.model();
      for (const block of blocks) if (isRecord(block) && block.type === 'tool_use') fold.call(text(block.id), text(block.name), text(recordOf(block.input).command));
      return;
    }
    let results = 0;
    for (const block of blocks) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;
      fold.result(text(block.tool_use_id));
      results += 1;
    }
    if (results > 0) return;
    fold.ended(text(message.content) || blocks.filter(isRecord).map((block) => text(block.text)).join('\n'));
    fold.input();
  };
}

function codexCommand(payload) {
  const raw = text(payload.arguments) || text(payload.input);
  try {
    const args = recordOf(JSON.parse(text(payload.arguments)));
    return text(args.cmd) || text(args.command) || raw;
  } catch {
    return raw;
  }
}

function codexRecords(fold) {
  let branch = null;
  let folder = null;
  const begin = (entry) => fold.begin(entry.timestamp, branch, folder, true);
  return (entry) => {
    const payload = recordOf(entry.payload);
    if (entry.type === 'session_meta') branch = text(recordOf(payload.git).branch) || null;
    else if (entry.type === 'turn_context') folder = text(payload.cwd) || folder;
    else if (entry.type === 'event_msg') {
      if ((payload.type === 'task_started' || payload.type === 'user_message' || (payload.type === 'item_completed' && recordOf(payload.item).type === 'UserMessage')) && begin(entry)) fold.input();
    } else if (entry.type === 'response_item') {
      switch (payload.type) {
        case 'message':
          if (payload.role !== 'assistant') break;
        // falls through
        case 'reasoning':
          if (begin(entry)) fold.model();
          break;
        case 'function_call':
        case 'custom_tool_call':
          if (!begin(entry)) break;
          fold.model();
          fold.call(text(payload.call_id), text(payload.name), codexCommand(payload));
          break;
        case 'function_call_output':
        case 'custom_tool_call_output':
          if (begin(entry)) fold.result(text(payload.call_id));
          break;
        default:
      }
    }
  };
}

const RECORDS = { claude: claudeRecords, codex: codexRecords };

/** Gives every line with a marker to `take`, as bytes that are valid only during the call. Throws when the file cannot be read. */
function scanLines(path, markerEnds, take, stats) {
  const fd = openSync(path, 'r');
  try {
    let buffer = Buffer.allocUnsafeSlow(CHUNK_BYTES);
    let kept = 0; // bytes of an unfinished line at the start of the buffer
    let afterCr = false;
    const line = (start, end, marker) => {
      // Looks at each start of a marker inside the line; `marker` is the first one at or after `start`.
      for (let at = marker; at !== -1 && at < end; at = buffer.indexOf(MARKER_START, at + 1)) {
        const from = at + MARKER_START.length;
        if (from < end && markerEnds.some((word) => from + word.length <= end && buffer.compare(word, 0, word.length, from, from + word.length) === 0)) {
          if (stats) { stats.linesParsed += 1; stats.bytesDecoded += end - start; }
          return take(buffer.subarray(start, end));
        }
      }
      if (stats) stats.linesSkipped += 1;
      return undefined;
    };
    for (;;) {
      if (kept === buffer.length) {
        const larger = Buffer.allocUnsafeSlow(buffer.length * 2);
        buffer.copy(larger, 0, 0, kept);
        buffer = larger;
      }
      const startedAt = stats ? clock() : 0;
      const count = readSync(fd, buffer, kept, buffer.length - kept, null);
      if (stats) { stats.readMs += clock() - startedAt; stats.bytesRead += count; }
      const size = kept + count;
      const window = buffer.subarray(0, size);
      const hasCr = window.indexOf(CR, kept) !== -1;
      let start = 0;
      let marker = -2; // not searched yet
      const finish = (end) => {
        if (marker !== -1 && marker < start) marker = window.indexOf(MARKER_START, start);
        line(start, end, marker === -1 || marker >= end ? -1 : marker);
      };
      if (count === 0) {
        // The last line needs no newline.
        if (size > 0) finish(size);
        return;
      }
      let from = kept;
      while (from < size) {
        let end = window.indexOf(LF, from);
        if (hasCr) {
          const cr = window.indexOf(CR, from);
          if (cr !== -1 && (end === -1 || cr < end)) end = cr;
        }
        if (end === -1) break;
        // The newline of CR LF belongs to the line end before it.
        const second = window[end] === LF && end === start && (end > 0 ? window[end - 1] === CR : afterCr);
        if (!second) finish(end);
        start = end + 1;
        from = start;
      }
      afterCr = window[size - 1] === CR;
      buffer.copyWithin(0, start, size);
      kept = size - start;
    }
  } finally {
    closeSync(fd);
  }
}

export async function readActivity(query, stats = null) {
  if (!hasTranscriptReader(query.kind)) return null;
  const activity = { firstAt: null, lastAt: null, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [] };
  const startedAt = stats ? clock() : 0;
  const folder = claudeSessionDirForTranscript(query.path, basename(query.path, '.jsonl'));
  const subagents = folder ? listClaudeSessionSubagentTranscripts(folder).transcripts : [];
  if (stats) stats.discoveryMs = clock() - startedAt;
  for (const path of [query.path, ...subagents]) {
    const take = RECORDS[query.kind](new Fold(query, activity));
    try {
      scanLines(path, MARKER_ENDS[query.kind], (bytes) => {
        let entry;
        const parseFrom = stats ? clock() : 0;
        try { entry = JSON.parse(bytes.toString('utf8')); } catch { return; } finally { if (stats) stats.jsonParseMs += clock() - parseFrom; }
        if (isRecord(entry)) take(entry);
      }, stats);
    } catch {
      return null;
    }
  }
  return activity;
}

/** What the control counts when it is asked to; `jsonParseMs` includes decoding. */
export const createStats = () => ({ discoveryMs: 0, readMs: 0, jsonParseMs: 0, bytesRead: 0, bytesDecoded: 0, linesParsed: 0, linesSkipped: 0 });

export function createArm() {
  return {
    run: async (query, probe) => {
      if (!probe) return readActivity(query);
      const stats = createStats();
      const heapBefore = process.memoryUsage().heapUsed;
      const startedAt = clock();
      const activity = await readActivity(query, stats);
      const ms = clock() - startedAt;
      Object.assign(probe, stats, { mibPerSecond: stats.bytesRead / 1024 ** 2 / (ms / 1e3), heapChangeBytes: process.memoryUsage().heapUsed - heapBefore });
      return activity;
    },
  };
}

export const CONTROL_ARM = { name: 'control', module: import.meta.url };
