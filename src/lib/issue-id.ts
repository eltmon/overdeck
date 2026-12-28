/**
 * Unified Issue ID Parser
 *
 * Handles multiple issue ID formats:
 * - Standard:  PREFIX-NUMBER  (e.g., MIN-123, PAN-456)
 * - Rally:     TYPENUMBER     (e.g., F29698, US12345, DE118304, TA4567)
 * - Custom:    Per-project regex patterns
 */

import { RALLY_TYPES } from './issue-id-pattern.js';
import type { ProjectConfig } from './projects.js';

export { RALLY_ID, RALLY_ID_LOWER, RALLY_TYPES, issueHasPrefix, isRallyId, rallyIdInAgentName } from './issue-id-pattern.js';

const RALLY_PARTS = new RegExp(`^(${RALLY_TYPES})(\\d+)$`, 'i');

/**
 * Parsed representation of any issue ID format.
 */
export interface ParsedIssueId {
  /** Original ID as provided (e.g., "MIN-123", "F29698") */
  raw: string;
  /** Extracted prefix for project resolution (e.g., "MIN", "F", "US") */
  prefix: string;
  /** Numeric portion (e.g., 123, 29698) */
  number: number;
  /** Normalized lowercase form for filesystem use (e.g., "min-123", "f29698") */
  normalized: string;
  /** Format that was matched */
  format: 'standard' | 'rally' | 'custom';
}

/**
 * Parse an issue ID into its components.
 *
 * Supports:
 * - Standard:  PREFIX-NUMBER  (e.g., MIN-123, PAN-456)
 * - Rally:     TYPENUMBER     (e.g., F29698, US12345, DE118304, TA4567)
 * - Custom:    Per-project regex patterns
 *
 * @param issueId - The raw issue ID string
 * @param projectConfig - Optional project config for custom patterns
 * @returns ParsedIssueId or null if no format matches
 */
export function parseIssueId(issueId: string, projectConfig?: ProjectConfig): ParsedIssueId | null {
  // Standard format first (most common): PREFIX-NUMBER
  const standardMatch = issueId.match(/^([A-Za-z]+)-(\d+)$/);
  if (standardMatch) {
    return {
      raw: issueId,
      prefix: standardMatch[1].toUpperCase(),
      number: parseInt(standardMatch[2], 10),
      normalized: issueId.toLowerCase(),
      format: 'standard',
    };
  }

  // Rally format: TYPE_PREFIX followed by NUMBER (no separator)
  // Known Rally prefixes: F (Feature), US (User Story), DE (Defect),
  // TA (Task), TC (Test Case)
  const rallyMatch = issueId.match(RALLY_PARTS);
  if (rallyMatch) {
    return {
      raw: issueId,
      prefix: rallyMatch[1].toUpperCase(),
      number: parseInt(rallyMatch[2], 10),
      normalized: issueId.toLowerCase(),
      format: 'rally',
    };
  }

  // Custom project pattern if provided
  if (projectConfig?.issue_pattern) {
    const customMatch = issueId.match(new RegExp(projectConfig.issue_pattern, 'i'));
    if (customMatch && customMatch[1] && customMatch[2]) {
      return {
        raw: issueId,
        prefix: customMatch[1].toUpperCase(),
        number: parseInt(customMatch[2], 10),
        normalized: issueId.toLowerCase(),
        format: 'custom',
      };
    }
  }

  return null;
}

/**
 * Extract just the team/project prefix from an issue ID.
 * Handles standard (MIN-123), Rally (F29698), and custom formats.
 */
export function extractPrefix(issueId: string): string | null {
  const parsed = parseIssueId(issueId);
  return parsed?.prefix ?? null;
}

/**
 * Extract the numeric portion of an issue ID.
 * Handles standard (MIN-123), Rally (F29698), and custom formats.
 */
export function extractNumber(issueId: string): number | null {
  const parsed = parseIssueId(issueId);
  return parsed?.number ?? null;
}

/**
 * Get the normalized (lowercase, filesystem-safe) form of an issue ID.
 * Standard IDs keep the dash: "min-123". Rally IDs stay concatenated: "f29698".
 */
export function normalizeIssueId(issueId: string): string {
  const parsed = parseIssueId(issueId);
  return parsed?.normalized ?? issueId.toLowerCase();
}

/**
 * Resolve an issue ID from either a raw issue ID or an agent session name.
 *
 * CLI commands accept both "PAN-123" and "agent-pan-123" as input.
 * This function strips the "agent-" prefix if present and returns the
 * canonical uppercase issue ID.
 *
 * Examples:
 *   resolveIssueIdSync("PAN-123")       → "PAN-123"
 *   resolveIssueIdSync("pan-123")       → "PAN-123"
 *   resolveIssueIdSync("agent-pan-123") → "PAN-123"
 */
export function resolveIssueId(input: string): string {
  const stripped = input.replace(/^agent-/i, '');
  return stripped.toUpperCase();
}

/**
 * Every issueId whose agent state dir matches a bare numeric input (PAN-4465).
 * Scans ~/.overdeck/agents/ for state dirs matching `agent-<prefix>-<num>`
 * whose state.json issueId ends in `-<num>`. Deduplicated with a Set.
 * Empty for non-digit input or an unreadable agents dir.
 */
export function listBareNumericIssueMatches(input: string, overdeckHome?: string): string[] {
  if (!/^\d+$/.test(input)) return [];
  const home = overdeckHome ?? `${process.env.HOME}/.overdeck`;
  const agentsDir = `${home}/agents`;
  try {
    // Sync FS is acceptable in CLI entry points (server code uses fs/promises).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs');
    if (!fs.existsSync(agentsDir)) return [];
    const dirents = fs.readdirSync(agentsDir);
    const matches: string[] = [];
    const suffix = `-${input}`;
    for (const name of dirents) {
      if (!name.startsWith('agent-')) continue;
      if (!name.endsWith(suffix)) continue;
      const stateJson = `${agentsDir}/${name}/state.json`;
      if (!fs.existsSync(stateJson)) continue;
      // Extract the issueId from inside state.json — authoritative.
      try {
        const raw = fs.readFileSync(stateJson, 'utf-8');
        const parsed = JSON.parse(raw) as { issueId?: string };
        if (parsed.issueId && parsed.issueId.endsWith(`-${input}`)) {
          matches.push(parsed.issueId);
        }
      } catch {
        // Skip unreadable state files.
      }
    }
    return [...new Set(matches)];
  } catch {
    return [];
  }
}

/**
 * Resolve a possibly-bare numeric ID (e.g., "1148") to a fully-prefixed
 * canonical ID (e.g., "PAN-1148") by probing the local agent state directory.
 *
 * Strategy:
 *   1. If input already has a prefix (PAN-1148, agent-pan-1148, F29698, etc.),
 *      delegate to resolveIssueIdSync and return.
 *   2. If input is bare digits, scan ~/.overdeck/agents/ for state dirs
 *      matching `agent-<prefix>-<num>` with a valid state.json. If exactly
 *      one matches, return `<PREFIX>-<num>`.
 *   3. If zero matches → return null (caller decides how to fail).
 *   4. If multiple matches → return null (ambiguous; caller errors).
 *
 * Pure-sync, safe to call from CLI entry points. Reads filesystem only.
 */
export function resolveBareNumericId(input: string, overdeckHome?: string): string | null {
  if (/^\d+$/.test(input)) {
    const matches = listBareNumericIssueMatches(input, overdeckHome);
    return matches.length === 1 ? matches[0] : null;
  }
  return resolveIssueId(input);
}
