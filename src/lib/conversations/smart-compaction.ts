import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as self from './smart-compaction.js';
import { buildSpawnEnvForModel, getProviderEnvForModel } from '../agents.js';
import { getClaudePermissionFlags } from '../claude-permissions.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import { recordBackgroundAiCost } from '../background-ai/cost.js';
import type { AIProvider } from '../cost.js';
import { isContextOverflowError } from '../context-overflow.js';
import { streamAllLines } from '../costs/transcript-line-stream.js';
import { findLastRecord } from '../transcript-last-record.js';
import { buildSummaryPrompt, buildTurnPrefixPrompt } from './summary-prompts.js';

/** Record summary-fork/compaction spend from a `claude -p --output-format json`
 * envelope. Best-effort; never throws into the caller (PAN-1589). */
function recordSummaryForkCost(model: string, envelope: Record<string, unknown>): void {
  const usage = (envelope['usage'] ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const m = model.toLowerCase();
  const provider: AIProvider = m.includes('gpt') ? 'openai' : m.includes('gemini') ? 'google' : 'anthropic';
  recordBackgroundAiCost({
    feature: 'summaryFork',
    provider,
    model,
    usage: {
      inputTokens: num(usage['input_tokens']),
      outputTokens: num(usage['output_tokens']),
      cacheReadTokens: num(usage['cache_read_input_tokens']),
      cacheWriteTokens: num(usage['cache_creation_input_tokens']),
    },
    costUsd: typeof envelope['total_cost_usd'] === 'number' ? (envelope['total_cost_usd'] as number) : undefined,
  });
}

const SUMMARY_TIMEOUT_MS = 60_000;
const FORK_SUMMARY_TIMEOUT_MS = 300_000;
const DEFAULT_SUMMARY_MODEL = 'claude-haiku-5-5';

export interface CompactionOptions {
  jsonlPath: string;
  model?: string;
  keepRecentTokens?: number;
  reserveTokens?: number;
  richMode?: boolean;
  /** 'compact' = native compaction (returns stub if nothing to summarize). 'fork' = always produce a real summary for conversation forks. */
  mode?: 'compact' | 'fork';
  /** When true, include thinking block content in the serialized conversation sent to the summary model. Default: true. */
  includeThinkingInSummary?: boolean;
  /** Runtime harness used for model-backed summary generation. */
  harness?: RuntimeName;
}

export interface CompactionResult {
  summary: string;
  tokensBefore: number;
  firstKeptEntryIndex: number;
  summaryModel: string | null;
  readFiles: string[];
  modifiedFiles: string[];
}

interface FileOperations {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

interface CutPointResult {
  firstKeptEntryIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
}

// ============================================================================
// Entry parsing
// ============================================================================

/**
 * The entries a summary needs: from the last compaction summary to the end, or all of them without one.
 * `findPreviousCompactBoundary` starts at that same record, so what comes before it is never used and is
 * not read (PAN-7161).
 */
export async function parseEntries(jsonlPath: string): Promise<any[]> {
  const lastSummary = await findLastRecord(jsonlPath, '"isCompactSummary"', (record) => {
    const message = record['message'] as { content?: unknown } | undefined;
    return record['type'] === 'user' && record['isCompactSummary'] && message?.content ? true : null;
  });
  const entries: any[] = [];
  await streamAllLines(jsonlPath, (line) => {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed
    }
  }, lastSummary?.offset ?? 0);
  return entries;
}

// ============================================================================
// Token estimation (chars/4 heuristic, conservative)
// ============================================================================

function estimateTokens(entry: any): number {
  if (!entry) return 0;

  // Compact boundary / system entries
  if (entry.type === 'system' || entry.subtype === 'compact_boundary') {
    const text = entry.content || '';
    return Math.ceil(text.length / 4);
  }

  // User entries (including compact summaries and tool results)
  if (entry.type === 'user' && entry.message) {
    const content = entry.message.content;
    if (typeof content === 'string') {
      return Math.ceil(content.length / 4);
    }
    if (Array.isArray(content)) {
      let chars = 0;
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          chars += block.text.length;
        } else if (block.type === 'tool_result') {
          // Estimate tool result content
          if (typeof block.content === 'string') {
            chars += block.content.length;
          } else if (Array.isArray(block.content)) {
            for (const b of block.content) {
              if (b.text) chars += b.text.length;
            }
          }
        } else if (block.type === 'image') {
          chars += 4800; // ~1200 tokens
        }
      }
      return Math.ceil(chars / 4);
    }
  }

  // Assistant entries
  if (entry.type === 'assistant' && entry.message) {
    const content = entry.message.content;
    if (Array.isArray(content)) {
      let chars = 0;
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          chars += block.text.length;
        } else if (block.type === 'thinking' && block.thinking) {
          chars += block.thinking.length;
        } else if (block.type === 'tool_use') {
          chars += block.name?.length || 0;
          chars += JSON.stringify(block.input || {}).length;
        }
      }
      return Math.ceil(chars / 4);
    }
    if (typeof content === 'string') {
      return Math.ceil(content.length / 4);
    }
  }

  return 0;
}

function estimateContextTokens(entries: any[]): number {
  // Use the last assistant usage if available, otherwise heuristic
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === 'assistant' && entry.message?.usage) {
      const u = entry.message.usage;
      if (typeof u.input_tokens === 'number') {
        let total = u.input_tokens || 0;
        if (typeof u.output_tokens === 'number') total += u.output_tokens;
        if (typeof u.cache_creation_input_tokens === 'number') total += u.cache_creation_input_tokens;
        if (typeof u.cache_read_input_tokens === 'number') total += u.cache_read_input_tokens;
        if (total <= 0) continue;
        // Add trailing entries after this assistant
        for (let j = i + 1; j < entries.length; j++) {
          total += estimateTokens(entries[j]);
        }
        return total;
      }
      if (typeof u.inputTokens === 'number') {
        let total = u.inputTokens || 0;
        if (typeof u.outputTokens === 'number') total += u.outputTokens;
        if (typeof u.cacheCreationInputTokens === 'number') total += u.cacheCreationInputTokens;
        if (typeof u.cacheReadInputTokens === 'number') total += u.cacheReadInputTokens;
        if (total <= 0) continue;
        for (let j = i + 1; j < entries.length; j++) {
          total += estimateTokens(entries[j]);
        }
        return total;
      }
    }
  }

  // Fallback: sum all heuristics
  return entries.reduce((sum, e) => sum + estimateTokens(e), 0);
}

// ============================================================================
// File operation tracking
// ============================================================================

function createFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function extractFileOpsFromEntries(entries: any[]): FileOperations {
  const fileOps = createFileOps();
  for (const entry of entries) {
    if (entry.type !== 'assistant' || !entry.message?.content) continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type !== 'tool_use' || !block.input) continue;
      const path = block.input.file_path || block.input.path;
      if (!path) continue;
      switch (block.name) {
        case 'Read':
        case 'read':
          fileOps.read.add(path);
          break;
        case 'Write':
        case 'write':
          fileOps.written.add(path);
          break;
        case 'Edit':
        case 'edit':
          fileOps.edited.add(path);
          break;
      }
    }
  }
  return fileOps;
}

function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readOnly = [...fileOps.read].filter(f => !modified.has(f)).sort();
  return { readFiles: readOnly, modifiedFiles: [...modified].sort() };
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) {
    sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`);
  }
  if (sections.length === 0) return '';
  return '\n\n' + sections.join('\n\n');
}

// ============================================================================
// Previous compact boundary detection
// ============================================================================

function findPreviousCompactBoundary(entries: any[]): { index: number; summary: string } | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    // Overdeck native compaction writes compact_boundary then a user summary entry
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      // Look immediately after for the summary user message
      if (i + 1 < entries.length) {
        const next = entries[i + 1];
        if (next.type === 'user' && next.isCompactSummary && next.message?.content) {
          return { index: i, summary: next.message.content };
        }
      }
    }
    // Also detect older compact summary entries
    if (entry.type === 'user' && entry.isCompactSummary && entry.message?.content) {
      return { index: i, summary: entry.message.content };
    }
  }
  return null;
}

// ============================================================================
// Cut point detection (inspired by Pi agent)
// ============================================================================

function isUserMessageEntry(entry: any): boolean {
  if (entry.type !== 'user' || !entry.message) return false;
  const content = entry.message.content;
  // A pure tool_result user entry is not a turn-starting user message
  if (Array.isArray(content)) {
    const hasText = content.some((b: any) => b.type === 'text' && b.text?.trim());
    return hasText;
  }
  if (typeof content === 'string') {
    return content.trim().length > 0;
  }
  return false;
}

function isAssistantEntry(entry: any): boolean {
  return entry.type === 'assistant' && !!entry.message;
}

function findValidCutPoints(entries: any[], startIndex: number, endIndex: number): number[] {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    if (isUserMessageEntry(entries[i]) || isAssistantEntry(entries[i])) {
      cutPoints.push(i);
    }
  }
  return cutPoints;
}

function findTurnStartIndex(entries: any[], entryIndex: number, startIndex: number): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isUserMessageEntry(entries[i])) {
      return i;
    }
  }
  return -1;
}

function findCutPoint(
  entries: any[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
): CutPointResult {
  const cutPoints = findValidCutPoints(entries, startIndex, endIndex);
  if (cutPoints.length === 0) {
    return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0];

  for (let i = endIndex - 1; i >= startIndex; i--) {
    const tokens = estimateTokens(entries[i]);
    accumulatedTokens += tokens;

    if (accumulatedTokens >= keepRecentTokens) {
      for (let c = 0; c < cutPoints.length; c++) {
        if (cutPoints[c] >= i) {
          cutIndex = cutPoints[c];
          break;
        }
      }
      break;
    }
  }

  // Scan backwards to include non-message metadata entries after a boundary.
  // Never scan past the previous valid cut point (or the original cut point
  // itself if it's the first valid one).
  const originalCutIndex = cutIndex;
  const cutPointArrayIndex = cutPoints.findIndex((cp) => cp === originalCutIndex);
  const minCutIndex = cutPointArrayIndex > 0 ? cutPoints[cutPointArrayIndex - 1]! + 1 : originalCutIndex;

  while (cutIndex > startIndex && cutIndex > minCutIndex) {
    const prev = entries[cutIndex - 1];
    if (prev.type === 'system' && prev.subtype === 'compact_boundary') break;
    if (isUserMessageEntry(prev) || isAssistantEntry(prev)) break;
    cutIndex--;
  }

  const isUser = isUserMessageEntry(entries[cutIndex]);
  const turnStartIndex = isUser ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !isUser && turnStartIndex !== -1,
  };
}

// ============================================================================
// Conversation serialization
// ============================================================================

const TOOL_RESULT_MAX_CHARS = 2000;

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

function serializeEntry(entry: any, includeThinking: boolean = true): string | undefined {
  if (entry.type === 'user' && entry.message) {
    const content = entry.message.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          parts.push(block.text);
        } else if (block.type === 'tool_result') {
          let resultText = '';
          if (typeof block.content === 'string') {
            resultText = block.content;
          } else if (Array.isArray(block.content)) {
            resultText = block.content
              .filter((b: any) => b.type === 'text' && b.text)
              .map((b: any) => b.text)
              .join('\n');
          }
          if (resultText) {
            parts.push(`[Tool result]: ${truncateForSummary(resultText, TOOL_RESULT_MAX_CHARS)}`);
          }
        }
      }
      text = parts.join('\n');
    }
    if (text.trim()) {
      return `[User]: ${text.trim()}`;
    }
  }

  if (entry.type === 'assistant' && entry.message) {
    const content = entry.message.content;
    const parts: string[] = [];
    if (Array.isArray(content)) {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'thinking' && block.thinking && includeThinking) {
          textParts.push(`[thinking]: ${block.thinking}`);
        } else if (block.type === 'tool_use') {
          const args = block.input || {};
          const argsStr = Object.entries(args)
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(', ');
          toolCalls.push(`${block.name}(${argsStr})`);
        }
      }
      if (textParts.length) parts.push(`[Assistant]: ${textParts.join('\n')}`);
      if (toolCalls.length) parts.push(`[Assistant tool calls]: ${toolCalls.join('; ')}`);
    } else if (typeof content === 'string') {
      parts.push(`[Assistant]: ${content}`);
    }
    if (parts.length) {
      return parts.join('\n\n');
    }
  }

  if (entry.type === 'system' && entry.subtype === 'compact_boundary' && entry.content) {
    return `[Context checkpoint]: ${entry.content}`;
  }

  return undefined;
}

export function serializeConversation(entries: any[], includeThinking: boolean = true): string {
  const parts: string[] = [];
  for (const entry of entries) {
    const serialized = serializeEntry(entry, includeThinking);
    if (serialized) parts.push(serialized);
  }
  return parts.join('\n\n');
}

// ============================================================================
// LLM call
// ============================================================================

async function runPiModelSummary(prompt: string, model: string, timeoutMs?: number): Promise<string> {
  const sessionDir = await mkdtemp(join(tmpdir(), 'overdeck-pi-summary-'));
  const effectiveTimeout = timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const spawnEnv = await buildSpawnEnvForModel(model);

  const child = spawn('omp', [
    '--mode', 'rpc',
    '--model', model,
    '--session-dir', sessionDir,
    '--no-context-files',
  ], {
    env: spawnEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf-8');
  child.stderr.setEncoding('utf-8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });

  try {
    return await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`Pi summary generation timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);

      child.on('error', err => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on('close', code => {
        clearTimeout(timeout);
        if (code !== 0 && !stdout.trim()) {
          const detail = stderr.trim() || `exit code ${code}`;
          reject(new Error(`Pi summary generation failed: ${detail}`));
          return;
        }
        const summary = stdout.trim();
        if (!summary) {
          reject(new Error('Pi summary generation returned empty output'));
          return;
        }
        resolve(summary);
      });

      child.stdin.end(`${JSON.stringify({ id: randomUUID(), type: 'prompt', message: prompt })}\n`);
    });
  } finally {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Run a summarisation prompt through the given harness and return the model's text output. */
export async function runModelSummary(prompt: string, model?: string, timeoutMs?: number, harness: RuntimeName = 'claude-code', allowedTools?: string[]): Promise<string> {
  const useModel = model || DEFAULT_SUMMARY_MODEL;
  console.log(`[claude-invoke] purpose=smart-summary | model=${useModel} | harness=${harness} | source=smart-compaction.ts:runModelSummary | promptChars=${prompt.length} | timeoutMs=${timeoutMs ?? SUMMARY_TIMEOUT_MS}`);

  if (getHarnessBehavior(harness).deliveryKind === 'rpc-fifo') {
    // Pi/omp runs in rpc mode and auto-executes tools, so it needs no allowlist.
    const summary = await runPiModelSummary(prompt, useModel, timeoutMs);
    console.log(`[claude-invoke] SUCCESS purpose=smart-summary | model=${useModel} | harness=${harness} | outputChars=${summary.length}`);
    return summary;
  }

  // PAN-5124 FR-5: the same minimum-version refusal a launch gets (D5-D7).
  const { binaryPath: command } = await prepareHarnessLaunch('claude-code', { model: useModel });

  const args = [
    '-p',
    '--output-format', 'json',
    '--model', useModel,
    ...getClaudePermissionFlags(),
    // Plain summary generation uses no tools; callers that instruct the model
    // to write a file (e.g. external handoff authoring) pass an allowlist so
    // the tool is auto-approved instead of stalling on a permission prompt
    // that headless `-p` mode can never answer.
    ...(allowedTools && allowedTools.length > 0 ? ['--allowedTools', ...allowedTools] : []),
  ];

  // Sanitize parent provider env (strip ANTHROPIC_BASE_URL etc.) and inject the
  // correct provider env for `useModel`. If provider env lookup fails (e.g.
  // missing API key), let it throw — the caller (compactConversationNative)
  // falls back to a heuristic summary.
  const spawnEnv = await buildSpawnEnvForModel(useModel);
  const injectedKeys = Object.keys(await getProviderEnvForModel(useModel));
  if (injectedKeys.length > 0) {
    console.log(`[smart-compaction] Spawning ${command} for summary with model ${useModel}, injecting provider env: ${injectedKeys.join(', ')}`);
  } else {
    console.log(`[smart-compaction] Spawning ${command} for summary with model ${useModel} (anthropic, parent provider env stripped)`);
  }

  const child = spawn(command, args, {
    env: spawnEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  const effectiveTimeout = timeoutMs ?? SUMMARY_TIMEOUT_MS;

  return await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Summary generation timed out after ${effectiveTimeout}ms`));
    }, effectiveTimeout);

    child.stdin.end(prompt);
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      clearTimeout(timeout);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        console.error(`[claude-invoke] FAILED purpose=smart-summary | model=${useModel} | error="exit code ${code}: ${detail.slice(0, 200)}"`);
        reject(new Error(`Summary generation failed: ${detail}`));
        return;
      }
      const raw = stdout.trim();
      if (!raw) {
        console.error(`[claude-invoke] FAILED purpose=smart-summary | model=${useModel} | error="empty output"`);
        reject(new Error(`Summary generation returned empty output`));
        return;
      }
      // `--output-format json` returns { result, usage, total_cost_usd, ... }.
      // Extract the summary text and record spend; fall back to raw stdout if
      // the output isn't the expected JSON envelope (defensive — PAN-1589).
      let summary = raw;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed['result'] === 'string') {
          summary = (parsed['result'] as string).trim();
          recordSummaryForkCost(useModel, parsed);
        }
      } catch {
        // Not JSON — treat the raw stdout as the summary (older CLI / unexpected).
      }
      if (!summary) {
        console.error(`[claude-invoke] FAILED purpose=smart-summary | model=${useModel} | error="empty result"`);
        reject(new Error(`Summary generation returned empty output`));
        return;
      }
      console.log(`[claude-invoke] SUCCESS purpose=smart-summary | model=${useModel} | outputChars=${summary.length}`);
      resolve(summary);
    });
  });
}

export function truncateHeadTail(input: string, ceilingChars: number): string {
  if (input.length <= ceilingChars) return input;
  const truncatedCount = input.length - ceilingChars;
  const marker = `[... ${truncatedCount} characters truncated ...]`;
  const headLength = Math.ceil(ceilingChars / 2);
  const tailLength = Math.floor(ceilingChars / 2);
  return `${input.slice(0, headLength)}${marker}${input.slice(input.length - tailLength)}`;
}

export async function generateSummaryFromPrompt(
  serialized: string,
  previousSummary: string | undefined,
  model: string | undefined,
  richMode: boolean,
  timeoutMs?: number,
  harness: RuntimeName = 'claude-code',
): Promise<string> {
  const fullPrompt = buildSummaryPrompt(serialized, previousSummary, richMode);

  try {
    return (await self.runModelSummary(fullPrompt, model, timeoutMs, harness));
  } catch (err) {
    if (!isContextOverflowError(err)) throw err;

    const ceiling = getChunkBudgetChars(model);
    const truncatedSerialized = truncateHeadTail(serialized, ceiling);
    const truncatedPrevious = previousSummary ? truncateHeadTail(previousSummary, ceiling) : undefined;
    const retryFullPrompt = buildSummaryPrompt(truncatedSerialized, truncatedPrevious, richMode);
    return (await self.runModelSummary(retryFullPrompt, model, timeoutMs, harness));
  }
}

async function generateTurnPrefixSummary(
  serialized: string,
  model: string | undefined,
  timeoutMs?: number,
  harness: RuntimeName = 'claude-code',
): Promise<string> {
  const fullPrompt = buildTurnPrefixPrompt(serialized);
  return (await self.runModelSummary(fullPrompt, model, timeoutMs, harness));
}

// ============================================================================
// Chunked incremental summarization
// ============================================================================

// Per-chunk serialized-content budget (in characters). Leaves room in the
// model's context window for the prompt template, the carried-forward
// <previous-summary>, and the generated output. Intentionally conservative
// — code-heavy content tokenizes denser than the 4-chars/token heuristic.
const CHUNK_BUDGET_CHARS_BY_MODEL: Record<string, number> = {
  'claude-haiku-4-5-20251001': 300_000,   // ~75k tokens content, 200k window
  // Haiku 5.5 has a 1M window, but prompts over 100K tokens cost 5x, and its
  // tokenizer yields ~30% more tokens per char: keep each chunk under 100K.
  // Kept by PAN-5124 D1.
  'claude-haiku-5-5': 240_000,
  'claude-sonnet-5-6': 1_200_000,         // ~300k tokens content, 1M window
  'claude-sonnet-5-5': 1_200_000,         // ~300k tokens content, 1M window
  'claude-sonnet-5': 1_200_000,           // ~300k tokens content, 1M window
  'claude-sonnet-4-6': 1_200_000,         // ~300k tokens content, 1M window
  'claude-fable-5-2': 1_200_000,          // ~300k tokens content, 1M window
  'claude-fable-5': 1_200_000,            // ~300k tokens content, large window
  'claude-opus-5-6': 1_200_000,           // ~300k tokens content, 1M window
  'claude-opus-5': 1_200_000,             // ~300k tokens content, 1M window
  'claude-opus-4-8': 1_200_000,           // ~300k tokens content, 1M window
  'claude-opus-4-7': 1_200_000,           // ~300k tokens content, 1M window
  'claude-opus-4-6': 1_200_000,           // ~300k tokens content, 1M window
};
const DEFAULT_CHUNK_BUDGET_CHARS = 300_000;

export function getChunkBudgetChars(model: string | undefined): number {
  // Size chunks for the model runModelSummary will actually run (PAN-5124 FR-4).
  const effective = model || DEFAULT_SUMMARY_MODEL;
  return CHUNK_BUDGET_CHARS_BY_MODEL[effective === 'claude-opus-5-5' ? 'claude-opus-5' : effective] ?? DEFAULT_CHUNK_BUDGET_CHARS;
}

function chunkEntriesByBudget(entries: any[], budgetChars: number): any[][] {
  const chunks: any[][] = [];
  let current: any[] = [];
  let currentChars = 0;
  for (const entry of entries) {
    const serialized = serializeEntry(entry);
    const size = serialized ? serialized.length + 2 : 0;
    if (currentChars + size > budgetChars && current.length > 0) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(entry);
    currentChars += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function generateChunkedSummary(
  entries: any[],
  initialPreviousSummary: string | undefined,
  model: string | undefined,
  richMode: boolean,
  timeoutMs: number,
  includeThinking: boolean = true,
  harness: RuntimeName = 'claude-code',
): Promise<string> {
  const budget = getChunkBudgetChars(model);
  const chunks = chunkEntriesByBudget(entries, budget);
  if (chunks.length === 0) {
    return initialPreviousSummary ?? '';
  }

  let running: string | undefined = initialPreviousSummary;
  for (let i = 0; i < chunks.length; i++) {
    const serialized = serializeConversation(chunks[i], includeThinking);
    if (!serialized.trim()) continue;
    console.log(
      `[smart-compaction] Summarizing chunk ${i + 1}/${chunks.length} ` +
      `(${serialized.length} chars, ${chunks[i].length} entries) with ${model ?? DEFAULT_SUMMARY_MODEL}`,
    );
    running = await generateSummaryFromPrompt(serialized, running, model, richMode, timeoutMs, harness);
  }

  return running ?? '';
}

/**
 * Split already-serialized transcript text into chunks that fit the summarizer
 * model's context budget. Splits on turn boundaries (the canonical serialized
 * form separates turns with a blank line) so a chunk never cuts mid-turn unless
 * a single turn is itself larger than the budget.
 */
function chunkSerializedTextByBudget(text: string, budgetChars: number): string[] {
  if (text.length <= budgetChars) return text.trim() ? [text] : [];
  const turns = text.split('\n\n');
  const chunks: string[] = [];
  let current = '';
  for (const turn of turns) {
    const candidate = current ? `${current}\n\n${turn}` : turn;
    if (candidate.length > budgetChars && current) {
      chunks.push(current);
      current = turn;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

/**
 * Harness-agnostic chunk-and-merge summarizer. Takes transcript text already
 * serialized by a ConversationTranscriptAdapter (so it works for any harness)
 * and runs the same incremental summary prompt the Claude-Code entry path uses,
 * carrying a running <previous-summary> forward across chunks. Returns the
 * final structured summary string.
 *
 * `harness` selects the summarizer LLM backend (claude-code or pi) and is
 * independent of which harness produced the transcript.
 */
export async function summarizeSerializedText(
  serialized: string,
  options: {
    model?: string;
    richMode?: boolean;
    timeoutMs?: number;
    harness?: RuntimeName;
  } = {},
): Promise<string> {
  const model = options.model;
  const richMode = options.richMode ?? false;
  const timeoutMs = options.timeoutMs ?? FORK_SUMMARY_TIMEOUT_MS;
  const harness = options.harness ?? 'claude-code';

  const budget = getChunkBudgetChars(model);
  const chunks = chunkSerializedTextByBudget(serialized, budget);
  if (chunks.length === 0) return '';

  let running: string | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (!chunk.trim()) continue;
    console.log(
      `[smart-compaction] Summarizing serialized chunk ${i + 1}/${chunks.length} ` +
      `(${chunk.length} chars) with ${model ?? DEFAULT_SUMMARY_MODEL}`,
    );
    running = await generateSummaryFromPrompt(chunk, running, model, richMode, timeoutMs, harness);
  }
  return running ?? '';
}

/** Generate a model-written summary of a session for compaction or a fork. */
export async function generateSmartSummary(options: CompactionOptions): Promise<CompactionResult> {
  const entries = await parseEntries(options.jsonlPath);
  if (entries.length === 0) {
    throw new Error(`Session file is empty: ${options.jsonlPath}`);
  }

  const isFork = options.mode === 'fork';
  // Forks summarize the entire conversation (no "kept" recent portion);
  // compaction keeps recent entries verbatim and only summarizes older history.
  const keepRecentTokens = options.keepRecentTokens ?? (isFork ? Number.MAX_SAFE_INTEGER : 20000);
  const model = options.model || DEFAULT_SUMMARY_MODEL;
  const richMode = options.richMode ?? false;
  const includeThinking = options.includeThinkingInSummary ?? true;
  const harness = options.harness ?? 'claude-code';
  const tokensBefore = estimateContextTokens(entries);

  // Detect previous compact boundary for incremental summarization
  const prevBoundary = findPreviousCompactBoundary(entries);
  let boundaryStart = 0;
  let previousSummary: string | undefined;
  if (prevBoundary) {
    boundaryStart = prevBoundary.index;
    previousSummary = prevBoundary.summary;
  }

  const boundaryEnd = entries.length;
  const cutPoint = findCutPoint(entries, boundaryStart, boundaryEnd, keepRecentTokens);

  // Determine which entries to summarize
  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

  const messagesToSummarize: any[] = [];
  for (let i = boundaryStart; i < historyEnd; i++) {
    messagesToSummarize.push(entries[i]);
  }

  const turnPrefixMessages: any[] = [];
  if (cutPoint.isSplitTurn) {
    for (let i = cutPoint.turnStartIndex; i < cutPoint.firstKeptEntryIndex; i++) {
      turnPrefixMessages.push(entries[i]);
    }
  }

  // Extract file ops from all relevant entries (summary + prefix + kept boundary)
  const fileOps = extractFileOpsFromEntries(messagesToSummarize);
  if (cutPoint.isSplitTurn) {
    const prefixOps = extractFileOpsFromEntries(turnPrefixMessages);
    prefixOps.read.forEach(f => fileOps.read.add(f));
    prefixOps.written.forEach(f => fileOps.written.add(f));
    prefixOps.edited.forEach(f => fileOps.edited.add(f));
  }
  // Also include file ops from entries AFTER the cut point up to the end
  // so the summary captures files touched in the "kept" recent work too
  const recentOps = extractFileOpsFromEntries(entries.slice(cutPoint.firstKeptEntryIndex));
  recentOps.read.forEach(f => fileOps.read.add(f));
  recentOps.written.forEach(f => fileOps.written.add(f));
  recentOps.edited.forEach(f => fileOps.edited.add(f));

  // Generate summaries
  const llmTimeoutMs = isFork ? FORK_SUMMARY_TIMEOUT_MS : undefined;
  let summary: string;
  let serializedHistory = serializeConversation(messagesToSummarize, includeThinking);
  let hasHistory = serializedHistory.trim().length > 0;

  // For forks, always produce a real summary. If the selected history slice is
  // empty (e.g. only metadata entries before the first valid cut point), fall
  // back to serializing the entire conversation.
  if (isFork && !hasHistory && !cutPoint.isSplitTurn) {
    const allMessages = entries.slice(boundaryStart, cutPoint.firstKeptEntryIndex);
    if (allMessages.length > 0) {
      serializedHistory = serializeConversation(allMessages, includeThinking);
      hasHistory = serializedHistory.trim().length > 0;
    }
  }

  const hasPrefix = cutPoint.isSplitTurn && turnPrefixMessages.length > 0;

  if (!hasHistory && !hasPrefix) {
    // Nothing to summarize — return previous summary or a minimal stub.
    // For forks, summarize the entire conversation via chunked incremental
    // passes (carrying <previous-summary> forward) so arbitrarily large
    // JSONL files fit the selected model's context window.
    if (isFork) {
      const forkTimeoutMs = llmTimeoutMs ?? FORK_SUMMARY_TIMEOUT_MS;
      // Summarize from the previous compact boundary (if any) forward — the
      // previousSummary already covers everything before boundaryStart.
      const forkEntries = boundaryStart > 0 ? entries.slice(boundaryStart) : entries;
      const anyContent = forkEntries.some((e) => serializeEntry(e, includeThinking));
      if (anyContent) {
        try {
          summary = await generateChunkedSummary(forkEntries, previousSummary, model, richMode, forkTimeoutMs, includeThinking, harness);
        } catch (error) {
          throw new Error(`Smart summary generation failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!summary.trim()) {
          throw new Error('Smart summary generation failed: chunked summarization produced empty output');
        }
      } else {
        summary = previousSummary || '## Goal\nContinue the current task.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- (none)\n\n### In Progress\n- [ ] Awaiting next instruction\n\n### Blocked\n- (none)\n\n## Key Decisions\n- (none)\n\n## Next Steps\n1. Await user instruction\n\n## Critical Context\n- (none)';
      }
    } else {
      const minimalStub = richMode
        ? '## Primary Request and Intent\nContinue the current task.\n\n## Key Technical Concepts\n- (none)\n\n## Files and Code Sections\n- (none)\n\n## Errors and fixes\n- (none)\n\n## Problem Solving\nNo issues encountered.\n\n## All user messages\n- (none)\n\n## Pending Tasks\n- (none)\n\n## Current Work\nAwaiting next instruction.\n\n## Optional Next Step\nAwait user instruction.'
        : '## Goal\nContinue the current task.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- (none)\n\n### In Progress\n- [ ] Awaiting next instruction\n\n### Blocked\n- (none)\n\n## Key Decisions\n- (none)\n\n## Next Steps\n1. Await user instruction\n\n## Critical Context\n- (none)';
      summary = previousSummary || minimalStub;
    }
  } else {
    try {
      if (hasPrefix) {
        const [historyResult, turnPrefixResult] = await Promise.all([
          hasHistory
            ? generateSummaryFromPrompt(serializedHistory, previousSummary, model, richMode, llmTimeoutMs, harness)
            : Promise.resolve('No prior history.'),
          generateTurnPrefixSummary(serializeConversation(turnPrefixMessages, includeThinking), model, llmTimeoutMs, harness),
        ]);
        summary = `${historyResult}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult}`;
      } else {
        summary = await generateSummaryFromPrompt(
          serializedHistory,
          previousSummary,
          model,
          richMode,
          llmTimeoutMs,
          harness,
        );
      }
    } catch (error) {
      throw new Error(`Smart summary generation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Append file operations
  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  summary += formatFileOperations(readFiles, modifiedFiles);

  return {
    summary,
    tokensBefore,
    firstKeptEntryIndex: cutPoint.firstKeptEntryIndex,
    summaryModel: model,
    readFiles,
    modifiedFiles,
  };
}
