#!/usr/bin/env node
/**
 * Record cost events from Claude Code transcript data
 * Started by sync-sources/hooks/lib/cost.ts with a hook payload on stdin
 *
 * Claude Code's PostToolUse events do NOT include token usage.
 * Instead, we read usage from the transcript JSONL file
 * (available via the transcript_path field in the event).
 *
 * Uses byte-offset tracking to efficiently process only new
 * transcript entries on each invocation.
 *
 * PAN-6221: after the main transcript it also tails the session's subagent
 * transcripts, `<session>/subagents/agent-*.jsonl` and
 * `<session>/subagents/workflows/<run>/agent-*.jsonl`, under a byte and time
 * budget with per-transcript offsets in `<session>.subagents.json`. Claude Code
 * reports the parent's main transcript on every event, even inside a subagent,
 * so this is the only live path for subagent spend. It also runs
 * on SubagentStop, where the transcript named by
 * `agent_transcript_path` is drained first. A subagent request whose dedup key
 * is already in `cost_events` (for example from `pan cost backfill`) is not
 * appended to the archive again; since PAN-7459 the main pass skips it too.
 *
 * PAN-7459: an advisor call inside a request is its own event, with session
 * type `advisor` and the request id `<requestId>#advisor-<n>`.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, openSync, readSync, fstatSync, closeSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { appendCostEvent, type CostEvent } from '../../src/lib/costs/events.js';
import { extractCostEventsFromLine } from '../../src/lib/costs/claude-cost-lines.js';
import {
  drainSubagentTranscript,
  isRequestRecorded,
  readSubagentOffsetMap,
  subagentOffsetMapPath,
  tailSubagentTranscripts,
  writeSubagentOffsetMap,
} from '../../src/lib/costs/claude-subagent-tail.js';
import { insertCostEvent } from '../../src/lib/overdeck/cost-sync.js';
import { claudeSessionDirForTranscript } from '../../src/lib/runtimes/storage/claude-code.js';
import { accountKeyFromEnv } from '../../src/lib/costs/account-key.js';
import { openOverdeckDatabaseForInsert } from '../../src/lib/overdeck/insert-only-db.js';
import type { SqliteDatabase } from '../../src/lib/database/driver.js';
import { overdeckHomeOf } from './lib/context.js';
import { acquireLock } from './lib/lock.js';

// ============== Types ==============

interface PostToolUseEvent {
  session_id?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_use_id?: string;
  /** PAN-6221: 'SubagentStop' when a subagent has finished. */
  hook_event_name?: string;
  /** PAN-6221: the finished subagent's transcript, set on SubagentStop. */
  agent_transcript_path?: string;
}

// ============== Main ==============

// Read PostToolUse event from stdin
let event: PostToolUseEvent;
try {
  const input = readFileSync(0, 'utf-8');
  event = JSON.parse(input) as PostToolUseEvent;
} catch {
  process.exit(0);
}

// Need transcript path to read usage data
const transcriptPath = event?.transcript_path;
if (!transcriptPath || !existsSync(transcriptPath)) {
  process.exit(0);
}

const sessionId = event?.session_id || 'unknown';

// State tracking: byte offset per session to avoid re-processing
const stateDir = join(overdeckHomeOf(process.env), 'costs', 'state');
mkdirSync(stateDir, { recursive: true });

// PAN-6221: one run for each session at a time. A run that gets no lock records nothing, and the
// next one catches up from the saved offsets. OVERDECK_COST_LOCK_WAIT_SECONDS exists for tests.
const release = await acquireLock(join(stateDir, sessionId), Number(process.env.OVERDECK_COST_LOCK_WAIT_SECONDS || 30) * 1000);
if (!release) process.exit(0);
process.on('exit', release);

const stateFile = join(stateDir, `${sessionId}.offset`);

let lastOffset = 0;
if (existsSync(stateFile)) {
  try {
    lastOffset = parseInt(readFileSync(stateFile, 'utf-8').trim(), 10) || 0;
  } catch { /* start from 0 */ }
}

// Load persisted seen requestIds to guard against crash-before-write duplicates (PAN-238)
// Claude Code's transcript can have multiple entries per requestId — we emit exactly one event per requestId.
const seenFile = join(stateDir, `${sessionId}.seen`);
const seenRequestIds = new Set<string>();
if (existsSync(seenFile)) {
  try {
    const seenContent = readFileSync(seenFile, 'utf-8').trim();
    if (seenContent) {
      for (const id of seenContent.split('\n')) {
        if (id.trim()) seenRequestIds.add(id.trim());
      }
    }
  } catch { /* start fresh */ }
}

// Get agent/issue context from environment, with git branch fallback
const agentId: string = process.env.OVERDECK_AGENT_ID || 'unattributed';
const sessionType: string = process.env.OVERDECK_SESSION_TYPE || 'implementation';
// Caveman A/B test variant — set by agent launcher when agents.caveman.ab_test is active (PAN-611)
const cavemanVariant = process.env.OVERDECK_CAVEMAN_VARIANT as 'enabled' | 'disabled' | 'off' | undefined;

// PAN-6221: resolved on first use, so a run with no new transcript content
// does not spawn git.
let resolvedIssueId: string | undefined;
function resolveIssueId(): string {
  if (resolvedIssueId !== undefined) return resolvedIssueId;
  let issueId: string = process.env.OVERDECK_ISSUE_ID || '';

  // Infer issue ID from git branch if not set (covers ad-hoc Claude sessions)
  if (!issueId || issueId === 'UNKNOWN') {
    try {
      const branch = execFileSync('git', ['branch', '--show-current'], {
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      const branchMatch = branch.match(/(pan|min|aud|krux|cli)[-](\d+)/i);
      if (branchMatch) {
        issueId = `${branchMatch[1].toUpperCase()}-${branchMatch[2]}`;
      }
    } catch {
      // Git not available or not in a repo — that's fine
    }
  }
  // A detached workspace still names its issue in its path.
  if (!issueId || issueId === 'UNKNOWN') {
    const folder = process.cwd().match(/(pan|min|aud|krux|cli)-(\d+)/i);
    if (folder) issueId = `${folder[1].toUpperCase()}-${folder[2]}`;
  }

  // Final fallback
  if (!issueId) {
    issueId = 'UNKNOWN';
  }
  resolvedIssueId = issueId;
  return issueId;
}

// PAN-5879: write SQLite rows through an insert-only connection, never the
// shared door. The door runs schema top-ups and backfills on open, which take
// the overdeck.db write lock, and this hook runs synchronously on every tool
// call. Opened on the first event; null when overdeck.db does not exist or
// cannot be opened, in which case the JSONL line is the record.
let costDb: SqliteDatabase | null | undefined;
function costDatabase(): SqliteDatabase | null {
  if (costDb === undefined) {
    try {
      costDb = openOverdeckDatabaseForInsert();
    } catch (err) {
      console.error('[cost-events] could not open overdeck.db (continuing with JSONL):', err);
      costDb = null;
    }
  }
  return costDb;
}

/** `pan cost backfill` stores a request without a request id under no key, but with the time of its line. */
function isStoredWithoutId(db: SqliteDatabase | null, record: CostEvent): boolean {
  if (!db) return false;
  try {
    return db.prepare('SELECT 1 FROM cost_events WHERE session_id = ? AND request_id IS NULL AND model = ? AND ts = ? LIMIT 1')
      .get(record.sessionId ?? null, record.model, Date.parse(record.ts)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Stores a request in the database and in the archive, each once, also when the transcript is read from its beginning
 * again or another writer works beside this one. False: the archive could not be written. The row comes first (PAN-7828):
 * the usage page counts every line of the archive, so only the writer whose row is new adds one.
 */
const recordOnce = (record: CostEvent, hasRequestId = true): boolean => {
  const key = record.requestId;
  const db = costDatabase();

  if (!key) {
    try {
      appendCostEvent(record, { db });
      return true;
    } catch (err) {
      console.error('[cost-events] archive append failed (retrying next run):', err);
      return false;
    }
  }

  // PAN-6221 D7: .seen, then cost_events, then the database row, then the archive line.
  if (seenRequestIds.has(key)) return true;
  if (isRequestRecorded(db, key) || (!hasRequestId && isStoredWithoutId(db, record))) {
    seenRequestIds.add(key);
    return true;
  }
  if (db) {
    try {
      // INSERT OR IGNORE returns false when another writer stored this key
      // between the lookup and the insert: it is then a duplicate.
      if (!insertCostEvent(record, db) && isRequestRecorded(db, key)) {
        seenRequestIds.add(key);
        return true;
      }
    } catch (err) {
      console.error('[cost-events] SQLite insert failed (archive still written):', err);
    }
  }
  try {
    appendCostEvent(record, { db: null });
  } catch (err) {
    console.error('[cost-events] archive append failed (retrying next run):', err);
    return false;
  }
  seenRequestIds.add(key);
  return true;
};

// Read only NEW content from the transcript (efficient for large files)
let fd: number;
try {
  fd = openSync(transcriptPath, 'r');
} catch {
  process.exit(0);
}

const stat = fstatSync(fd);
// Where the next run starts reading.
let nextOffset = stat.size;
// PAN-7828: a request has its own time, not the time at which it is read: after a gap that can be days later. A line
// without a time (none in 500,000 measured ones) gets the time of the line before it, else the start of the transcript.
let timeBefore = (lastOffset === 0 && stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime).toISOString();
if (stat.size <= lastOffset) {
  closeSync(fd);
} else {
  const bytesToRead = stat.size - lastOffset;
  const buffer = Buffer.alloc(bytesToRead);
  const bytesRead = readSync(fd, buffer, 0, bytesToRead, lastOffset);
  closeSync(fd);

  // PAN-7178: this runs beside Claude Code, not while it waits for the hook, so
  // the last line can be half written. Leave it for the next run: an offset past
  // it would lose that request.
  const completeBytes = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
  nextOffset = lastOffset + completeBytes;
  const newContent = buffer.toString('utf-8', 0, completeBytes);
  const lines = newContent.split('\n');
  const issueId = resolveIssueId();

  // Process new transcript lines looking for assistant messages with usage
  for (const line of lines) {
    if (!line.trim()) continue;

    try {
      // The request, then its advisor calls (PAN-7459). PAN-6079: the hook's row
      // wins the request_id dedup, so it must carry the effort itself.
      const extracted = extractCostEventsFromLine(line, { agentId, issueId, sessionType, sessionId, messageIdFallback: 'main', timeWithout: timeBefore });
      for (const { warnings: _warnings, ...costEvent } of extracted) {
        recordOnce({
          ...costEvent,
          accountKey: accountKeyFromEnv(process.env, extracted[0]!.provider),
          ...(cavemanVariant ? { cavemanVariant } : {}),
        }, line.includes('"requestId"'));
      }
    } catch {
      // Skip malformed lines silently
    }
    timeBefore = line.match(/"timestamp":"(\d{4}-[^"]+)"/)?.[1] ?? timeBefore;
  }
}

// PAN-6221: subagent pass. Runs even when the main transcript had no new bytes.
try {
  const sessionDir = claudeSessionDirForTranscript(transcriptPath, sessionId);
  if (sessionDir) {
    const mapPath = subagentOffsetMapPath(stateDir, sessionId);
    const map = readSubagentOffsetMap(mapPath);
    let changed = false;

    const recordSubagentLine = (line: string): boolean => {
      // D13: skip lines that cannot carry usage before parsing them.
      if (!line.includes('"usage"')) return true;
      const extracted = extractCostEventsFromLine(line, {
        agentId,
        issueId: resolveIssueId(),
        sessionType,
        sessionId,
        messageIdFallback: true,
        timeWithout: timeBefore,
      });
      let recorded = true;
      for (const { warnings: _warnings, ...costEvent } of extracted) {
        recorded = recordOnce({
          ...costEvent,
          accountKey: accountKeyFromEnv(process.env, extracted[0]!.provider),
          ...(cavemanVariant ? { cavemanVariant } : {}),
        }) && recorded;
      }
      return recorded;
    };

    // D16: on SubagentStop, drain the finished subagent's transcript first.
    const named = event.hook_event_name === 'SubagentStop' ? event.agent_transcript_path : undefined;
    if (named) {
      changed = drainSubagentTranscript(sessionDir, named, map, recordSubagentLine).changed || changed;
    }
    const tail = tailSubagentTranscripts(sessionDir, map, recordSubagentLine, {
      skipTranscripts: named ? [named] : [],
    });
    changed = tail.changed || changed;
    if (changed) writeSubagentOffsetMap(mapPath, map);
  }
} catch (err) {
  console.error('[cost-events] subagent pass failed:', err);
}

try {
  costDb?.close();
} catch { /* exiting anyway */ }

// Save new byte offset and seen requestIds for next invocation
writeFileSync(stateFile, String(nextOffset), 'utf-8');
if (seenRequestIds.size > 0) {
  writeFileSync(seenFile, Array.from(seenRequestIds).join('\n') + '\n', 'utf-8');
}

process.exit(0);
