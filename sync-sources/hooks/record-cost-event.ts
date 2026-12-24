#!/usr/bin/env node
/**
 * Record cost events from Claude Code transcript data
 * Called by heartbeat-hook with PostToolUse JSON on stdin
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
 * so this is the only live path for subagent spend. `subagent-stop-hook` also
 * runs this script on SubagentStop, where the transcript named by
 * `agent_transcript_path` is drained first. A subagent request whose dedup key
 * is already in `cost_events` (for example from `pan cost backfill`) is not
 * appended to the archive again.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, openSync, readSync, fstatSync, closeSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { homedir } from 'os';
import { calculateCost, getPricing, AIProvider } from '../../src/lib/cost.js';
import { appendCostEvent } from '../../src/lib/costs/events.js';
import { extractCostEventFromLine } from '../../src/lib/costs/claude-cost-lines.js';
import { observedEffortFromRecord } from '../../src/lib/claude-effort-transcript.js';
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

// ============== Types ==============

interface PostToolUseEvent {
  session_id?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_use_id?: string;
  /** PAN-6221: 'SubagentStop' when run by subagent-stop-hook. */
  hook_event_name?: string;
  /** PAN-6221: the finished subagent's transcript, set on SubagentStop. */
  agent_transcript_path?: string;
}

interface TranscriptUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface TranscriptEntry {
  type?: string;
  message?: {
    model?: string;
    usage?: TranscriptUsage;
  };
  requestId?: string;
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
const stateDir = join(process.env.HOME || homedir(), '.overdeck', 'costs', 'state');
mkdirSync(stateDir, { recursive: true });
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
      const entry = JSON.parse(line) as TranscriptEntry;

      // Only process assistant messages that have usage data
      if (entry.type !== 'assistant' || !entry.message?.usage) {
        continue;
      }

      // Skip already-seen requestIds — transcript has multiple entries per API request (PAN-238)
      const requestId = entry.requestId;
      if (requestId) {
        if (seenRequestIds.has(requestId)) {
          continue; // Duplicate entry for this request — already emitted a cost event
        }
        seenRequestIds.add(requestId);
      }

      const usage = entry.message.usage;
      const model: string = entry.message.model || 'claude-sonnet-4';

      const inputTokens = usage.input_tokens || 0;
      const outputTokens = usage.output_tokens || 0;
      const cacheReadTokens = usage.cache_read_input_tokens || 0;
      const cacheWriteTokens = usage.cache_creation_input_tokens || 0;

      // Skip entries with zero tokens
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
        continue;
      }
      const effort = observedEffortFromRecord(entry);

      // Determine provider from model name
      let provider: AIProvider = 'anthropic';
      if (model.includes('gpt')) {
        provider = 'openai';
      } else if (model.includes('gemini')) {
        provider = 'google';
      } else if (model.includes('kimi') || model.toLowerCase().startsWith('minimax')) {
        provider = 'custom';
      }

      // Get pricing and calculate cost. The old Effect-returning facades were
      // lazy and silently broke recording (PAN-1570); they're gone now (PAN-4002).
      // PAN-6056: an unpriced model is recorded at $0 so read-time pricing can price it.
      const pricing = getPricing(provider, model);
      const cost = pricing
        ? calculateCost({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          cacheTTL: '5m',
        }, pricing)
        : 0;

      // Record the cost event. PAN-1570: the old Effect-returning facade was a
      // lazy Effect that did nothing unless run, which silently dropped every
      // cost event after the PAN-1249 Effect migration; that facade is gone
      // (PAN-4002), and this is now the only `appendCostEvent`.
      appendCostEvent({
        ts: new Date().toISOString(),
        type: 'cost',
        agentId,
        issueId,
        sessionType,
        provider,
        model,
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        cost,
        ...(requestId ? { requestId } : {}),
        sessionId,
        // PAN-6079: the hook's row wins the request_id dedup, so it must carry the effort itself.
        ...(effort ? { effort } : {}),
        ...(cavemanVariant ? { cavemanVariant } : {}),
        accountKey: accountKeyFromEnv(process.env, provider),
      }, { db: costDatabase() });
    } catch {
      // Skip malformed lines silently
    }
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
      const extracted = extractCostEventFromLine(line, {
        agentId,
        issueId: resolveIssueId(),
        sessionType,
        sessionId,
        messageIdFallback: true,
      });
      if (!extracted) return true;
      const { warnings: _warnings, ...costEvent } = extracted;
      const record = {
        ...costEvent,
        accountKey: accountKeyFromEnv(process.env, costEvent.provider),
        ...(cavemanVariant ? { cavemanVariant } : {}),
      };
      const key = record.requestId;
      const db = costDatabase();

      if (!key) {
        try {
          appendCostEvent(record, { db });
          return true;
        } catch (err) {
          console.error('[cost-events] subagent archive append failed (retrying next run):', err);
          return false;
        }
      }

      // D7: .seen, then cost_events, then the database row, then the archive line.
      if (seenRequestIds.has(key)) return true;
      if (isRequestRecorded(db, key)) {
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
          console.error('[cost-events] subagent SQLite insert failed (archive still written):', err);
        }
      }
      try {
        appendCostEvent(record, { db: null });
      } catch (err) {
        console.error('[cost-events] subagent archive append failed (retrying next run):', err);
        return false;
      }
      seenRequestIds.add(key);
      return true;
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
