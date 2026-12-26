/**
 * Claude Code JSONL Parser
 *
 * Parse token usage from Claude Code session files.
 * Session files are stored at: ~/.claude/projects/<project-path-hash>/<session-id>.jsonl
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, basename } from 'path';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import { TokenUsage, calculateCost, getPricing, AIProvider } from '../cost.js';

// Claude Code JSONL message format
export interface ClaudeMessage {
  sessionId?: string;
  timestamp?: string;
  parentMessageId?: string;
  // Claude Code per-API-request id. Stable across the multiple JSONL lines of one response.
  requestId?: string;
  message?: {
    id?: string;
    role?: 'user' | 'assistant';
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation?: {
        ephemeral_1h_input_tokens?: number;
        ephemeral_5m_input_tokens?: number;
      };
    };
  };
  // Some messages have usage at top level
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation?: {
      ephemeral_1h_input_tokens?: number;
      ephemeral_5m_input_tokens?: number;
    };
  };
  model?: string;
}

// Parsed session usage
export interface SessionUsage {
  sessionId: string;
  sessionFile: string;
  startTime: string;
  endTime: string;
  model: string;  // Display name (normalized). Shows "sonnet-4-6 → opus-4-6" for upgrades
  usage: TokenUsage;  // Total tokens across all models
  cost: number;  // DEPRECATED: Uses first-model pricing (kept for backward compatibility)
  cost_v2?: number;  // NEW: Accurate per-message pricing
  cwd?: string;
  messageCount: number;
  modelBreakdown?: Record<string, {  // NEW: Cost/token breakdown by exact model ID
    cost: number;
    inputTokens: number;
    outputTokens: number;
    messageCount: number;
    // Optional per-model cache token counts (ohmypi/omp sessions; absent for Claude Code sessions)
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }>;
}

// Claude projects directory
function getClaudeProjectsDir(): string {
  return process.env.CLAUDE_PROJECTS_DIR || claudeProjectsRoot();
}

/**
 * Get all Claude Code project directories
 */
export function getProjectDirs(): string[] {
  const claudeProjectsDir = getClaudeProjectsDir();
  if (!existsSync(claudeProjectsDir)) {
    return [];
  }

  return readdirSync(claudeProjectsDir)
    .map(name => join(claudeProjectsDir, name))
    .filter(path => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    });
}

/**
 * A project directory's `.jsonl` files with each file's mtime, statted once
 * (PAN-6441 FR-5). A file that vanished mid-scan sorts as oldest.
 */
function listSessionFilesWithMtime(projectDir: string): Array<{ path: string; mtimeMs: number }> {
  if (!existsSync(projectDir)) {
    return [];
  }
  const entries: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of readdirSync(projectDir)) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(projectDir, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      // Vanished mid-scan.
    }
    entries.push({ path, mtimeMs });
  }
  return entries;
}

function newestFirst(entries: Array<{ path: string; mtimeMs: number }>): string[] {
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs).map((entry) => entry.path);
}

/**
 * Get session JSONL files for a project directory, newest first
 */
export function getSessionFiles(projectDir: string): string[] {
  return newestFirst(listSessionFilesWithMtime(projectDir));
}

/**
 * Get all session files across all projects, newest first
 */
export function getAllSessionFiles(): string[] {
  const entries: Array<{ path: string; mtimeMs: number }> = [];
  for (const projectDir of getProjectDirs()) {
    entries.push(...listSessionFilesWithMtime(projectDir));
  }
  return newestFirst(entries);
}

/**
 * Normalize model name for pricing lookup
 */
export function normalizeModelName(model: string): { provider: AIProvider; model: string } {
  // Claude models
  if (model.includes('claude')) {
    let normalizedModel = model;

    // Map full model IDs to pricing model names
    // Order matters - check more specific patterns first

    // Fable models (Mythos-class flagship): 5.2 and 5.1 before the bare 'fable' catch-all
    if (model.includes('fable-5-2') || model.includes('fable-5.2') || model.includes('fable.5.2')) {
      normalizedModel = 'claude-fable-5-2';
    } else if (model.includes('fable-5-1') || model.includes('fable-5.1')) {
      normalizedModel = 'claude-fable-5-1';
    } else if (model.includes('fable-5') || model.includes('fable.5') || model.includes('fable')) {
      normalizedModel = 'claude-fable-5';
    }

    // Opus models
    if (model.includes('opus-5-6') || model.includes('opus-5.6') || model.includes('opus.5.6')) {
      normalizedModel = 'claude-opus-5-6';
    } else if (model.includes('opus-5-5') || model.includes('opus-5.5') || model.includes('opus.5.5')) {
      normalizedModel = 'claude-opus-5-5';
    } else if (model.includes('opus-5') || model.includes('opus.5')) {
      normalizedModel = 'claude-opus-5';
    } else if (model.includes('opus-4-8') || model.includes('opus-4.8')) {
      normalizedModel = 'claude-opus-4-8';
    } else if (model.includes('opus-4-7') || model.includes('opus-4.7')) {
      normalizedModel = 'claude-opus-4-7';
    } else if (model.includes('opus-4-6') || model.includes('opus-4.6')) {
      normalizedModel = 'claude-opus-4-6';
    } else if (model.includes('opus-4-1') || model.includes('opus-4.1')) {
      normalizedModel = 'claude-opus-4-1';
    } else if (model.includes('opus-4') || model.includes('opus')) {
      normalizedModel = 'claude-opus-4';
    }

    // Sonnet models
    if (model.includes('sonnet-5-6') || model.includes('sonnet-5.6') || model.includes('sonnet.5.6')) {
      normalizedModel = 'claude-sonnet-5-6';
    } else if (model.includes('sonnet-5-5') || model.includes('sonnet-5.5') || model.includes('sonnet.5.5')) {
      normalizedModel = 'claude-sonnet-5-5';
    } else if (model.includes('sonnet-5') || model.includes('sonnet.5')) {
      normalizedModel = 'claude-sonnet-5';
    } else if (model.includes('sonnet-4-6') || model.includes('sonnet-4.6')) {
      normalizedModel = 'claude-sonnet-4-6';
    } else if (model.includes('sonnet-4-5') || model.includes('sonnet-4.5')) {
      normalizedModel = 'claude-sonnet-4-6';
    } else if (model.includes('sonnet-4') || model.includes('sonnet')) {
      normalizedModel = 'claude-sonnet-4';
    }

    // Haiku models - 5.5 before the bare 'haiku' default (which stays 4.5), 3 for legacy
    if (model.includes('haiku-5-5') || model.includes('haiku-5.5') || model.includes('haiku.5.5')) {
      normalizedModel = 'claude-haiku-5-5';
    } else if (model.includes('haiku-4-5') || model.includes('haiku-4.5')) {
      normalizedModel = 'claude-haiku-4-5';
    } else if (model.includes('haiku-3')) {
      normalizedModel = 'claude-haiku-3';
    } else if (model.includes('haiku')) {
      normalizedModel = 'claude-haiku-4-5';  // Default to current model
    }

    return { provider: 'anthropic', model: normalizedModel };
  }

  // OpenAI models
  if (model.includes('gpt')) {
    return { provider: 'openai', model };
  }

  // Google models
  if (model.includes('gemini')) {
    return { provider: 'google', model };
  }

  // MiniMax models
  if (model.includes('minimax')) {
    return { provider: 'custom', model };
  }

  // QuantumLlama models (synthetic benchmark provider, PAN-3252)
  if (model.startsWith('ql-')) {
    return { provider: 'custom', model };
  }

  // Local Ollama models (PAN-1641). Two spellings reach here: `ollama:<tag>` as
  // Overdeck stamps it on the agent, and the bare `<tag>` the harness writes into
  // its JSONL. A bare tag is `name:version` with no slash, which nothing else this
  // function can still reach looks like — every OpenRouter id carries a '/'. Local
  // inference has no per-token price and `custom` has no row for these tags, so
  // getPricing returns null and the run records $0.
  if (model.startsWith('ollama:') || /^[^/\s]+:[^/\s]+$/.test(model)) {
    return { provider: 'custom', model };
  }

  // Default to anthropic/claude
  return { provider: 'anthropic', model: 'claude-sonnet-4' };
}

/**
 * Parse a Claude Code session JSONL file and extract usage with per-message cost calculation
 *
 * This function calculates costs accurately for sessions that span multiple models
 * (e.g., when Claude Max auto-upgrades from Sonnet to Opus mid-conversation).
 *
 * Cost Calculation:
 * - `cost_v2`: Accurate per-message pricing. Each message is costed using its own model's pricing.
 * - `cost`: DEPRECATED. Uses first model's pricing for all messages (kept for backward compatibility).
 *
 * Model Display:
 * - Single model: "claude-sonnet-4-6" (normalized name)
 * - Multiple models: "claude-sonnet-4-6 → claude-opus-4-6" (progression of normalized names)
 *
 * Model Breakdown:
 * - Keys are exact model IDs (e.g., "claude-sonnet-4-5-20250929")
 * - Values contain per-model cost, token counts, and message count
 *
 * @param sessionFile - Path to the .jsonl session file
 * @returns Session usage summary with accurate multi-model costing, or null if no usage found
 */
export function parseClaudeSession(sessionFile: string): SessionUsage | null {
  if (!existsSync(sessionFile)) {
    return null;
  }

  const content = readFileSync(sessionFile, 'utf-8');
  const lines = content.split('\n').filter(line => line.trim());

  let sessionId = '';
  let startTime = '';
  let endTime = '';
  let primaryModel = '';
  let messageCount = 0;

  const totalUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  // NEW: Per-message cost tracking
  const modelBreakdown: Record<string, {
    cost: number;
    inputTokens: number;
    outputTokens: number;
    messageCount: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }> = {};
  let totalCostV2 = 0;

  // Claude Code repeats the same `usage` on every JSONL line of one API response
  // (text line, each tool_use line, …). Dedup on requestId/message.id so a multi-block
  // turn is counted once instead of inflating tokens/cost ~2-3×.
  const countedUsageIds = new Set<string>();

  for (const line of lines) {
    try {
      const msg: ClaudeMessage = JSON.parse(line);

      // Extract session ID from first message
      if (msg.sessionId && !sessionId) {
        sessionId = msg.sessionId;
      }

      // Track timestamps
      if (msg.timestamp) {
        if (!startTime || msg.timestamp < startTime) {
          startTime = msg.timestamp;
        }
        if (!endTime || msg.timestamp > endTime) {
          endTime = msg.timestamp;
        }
      }

      // Extract usage - can be in message.usage or top-level usage
      const usage = msg.message?.usage || msg.usage;
      const modelId = msg.message?.model || msg.model;  // Exact model ID
      const usageId = msg.requestId ?? msg.message?.id;

      if (usage && (usageId === undefined || !countedUsageIds.has(usageId))) {
        if (usageId !== undefined) countedUsageIds.add(usageId);
        // Accumulate total tokens (existing behavior)
        totalUsage.inputTokens += usage.input_tokens || 0;
        totalUsage.outputTokens += usage.output_tokens || 0;
        totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens || 0) + (usage.cache_read_input_tokens || 0);
        totalUsage.cacheWriteTokens = (totalUsage.cacheWriteTokens || 0) + (usage.cache_creation_input_tokens || 0);
        messageCount++;

        // NEW: Calculate cost for THIS message using THIS message's model
        if (modelId) {
          // Normalize model name for pricing lookup
          const { provider, model: normalizedModel } = normalizeModelName(modelId);
          const pricing = getPricing(provider, normalizedModel);

          if (pricing) {
            // Create message-specific usage object
            const msgUsage: TokenUsage = {
              inputTokens: usage.input_tokens || 0,
              outputTokens: usage.output_tokens || 0,
              cacheReadTokens: usage.cache_read_input_tokens || 0,
              cacheWriteTokens: usage.cache_creation_input_tokens || 0,
              cacheTTL: usage.cache_creation?.ephemeral_1h_input_tokens
                && !usage.cache_creation?.ephemeral_5m_input_tokens
                ? '1h'
                : '5m',
            };

            // Calculate cost for this message
            const msgCost = calculateCost(msgUsage, pricing);
            totalCostV2 += msgCost;

            // Track breakdown by exact model ID
            if (!modelBreakdown[modelId]) {
              modelBreakdown[modelId] = {
                cost: 0,
                inputTokens: 0,
                outputTokens: 0,
                messageCount: 0,
              };
            }
            modelBreakdown[modelId].cost += msgCost;
            modelBreakdown[modelId].inputTokens += msgUsage.inputTokens;
            modelBreakdown[modelId].outputTokens += msgUsage.outputTokens;
            modelBreakdown[modelId].cacheReadTokens = (modelBreakdown[modelId].cacheReadTokens || 0)
              + (msgUsage.cacheReadTokens || 0);
            modelBreakdown[modelId].cacheWriteTokens = (modelBreakdown[modelId].cacheWriteTokens || 0)
              + (msgUsage.cacheWriteTokens || 0);
            modelBreakdown[modelId].messageCount++;
          }
        }
      }

      // Track primary model (first model found - for backward compatibility)
      if (modelId && !primaryModel) {
        primaryModel = modelId;
      }
    } catch {
      // Skip invalid JSON lines
    }
  }

  // If no usage found, return null
  if (totalUsage.inputTokens === 0 && totalUsage.outputTokens === 0) {
    return null;
  }

  // Use filename as session ID if not found in messages
  if (!sessionId) {
    sessionId = basename(sessionFile, '.jsonl');
  }

  // Default model if not found
  if (!primaryModel) {
    primaryModel = 'claude-sonnet-4';
  }

  // Generate model display string (normalized names)
  // For multi-model sessions: "claude-sonnet-4-6 → claude-opus-4-6"
  // For single-model sessions: "claude-sonnet-4-6"
  const normalizedModels = Object.keys(modelBreakdown)
    .map(id => normalizeModelName(id).model);
  const modelDisplay = normalizedModels.length > 0
    ? (normalizedModels.length > 1
        ? normalizedModels.join(' → ')
        : normalizedModels[0])
    : normalizeModelName(primaryModel).model;

  // DEPRECATED: Calculate cost using first model (for backward compatibility)
  const { provider, model } = normalizeModelName(primaryModel);
  const pricing = getPricing(provider, model);
  const cost = pricing ? calculateCost(totalUsage, pricing) : 0;

  return {
    sessionId,
    sessionFile,
    startTime: startTime || new Date().toISOString(),
    endTime: endTime || new Date().toISOString(),
    model: modelDisplay,
    usage: totalUsage,
    cost,  // DEPRECATED: First-model pricing
    cost_v2: totalCostV2 > 0 ? totalCostV2 : undefined,  // NEW: Accurate per-message pricing
    messageCount,
    modelBreakdown: Object.keys(modelBreakdown).length > 0 ? modelBreakdown : undefined,  // NEW: Cost breakdown by model
  };
}

/**
 * Get the active session model for a workspace
 * Returns the full model ID (e.g., "claude-sonnet-4-5-20250929") from the most recent session file
 *
 * NOTE: Claude Max can auto-upgrade models mid-session (e.g., Sonnet → Opus).
 * We read from the END of the file to get the CURRENT model, not the initial one.
 */
export function getActiveSessionModel(workspacePath: string): string | null {
  try {
    // Convert workspace path to Claude project dir name
    // e.g., /home/user/projects/myn/workspaces/feature-min-664
    //    -> -home-user-projects-myn-workspaces-feature-min-664
    // NOTE: The directory name KEEPS the leading dash
    const projectDirName = encodeClaudeProjectDir(workspacePath);
    const projectDir = join(getClaudeProjectsDir(), projectDirName);

    // Find most recently modified session file
    const sessions = getSessionFiles(projectDir);
    if (sessions.length === 0) {
      return null;
    }

    // Parse the most recent session file to find model
    const mostRecentSession = sessions[0]; // Already sorted by mtime
    const content = readFileSync(mostRecentSession, 'utf-8');
    const lines = content.split('\n').filter(line => line.trim());

    // Read from END of file to get CURRENT model (may have been auto-upgraded by Claude Max)
    // Look at last 100 lines to find the most recent model entry
    const searchLines = lines.slice(-100);
    for (let i = searchLines.length - 1; i >= 0; i--) {
      try {
        const msg: ClaudeMessage = JSON.parse(searchLines[i]);
        const model = msg.message?.model || msg.model;
        // Skip synthetic/placeholder model values
        if (model && model !== '<synthetic>') {
          return model; // Return full model ID
        }
      } catch {
        // Skip invalid JSON lines
      }
    }

    // Fallback: check first few lines if nothing found at end
    for (let i = 0; i < Math.min(lines.length, 10); i++) {
      try {
        const msg: ClaudeMessage = JSON.parse(lines[i]);
        const model = msg.message?.model || msg.model;
        if (model && model !== '<synthetic>') {
          return model;
        }
      } catch {
        // Skip invalid JSON lines
      }
    }

    return null;
  } catch (error) {
    console.warn('Failed to get active session model:', error);
    return null;
  }
}
