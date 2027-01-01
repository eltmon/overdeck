/**
 * Path → index-key helpers for conversation-search transcripts. Imports only
 * node:path and the leaf modules of `runtimes/storage/`, so the embeddings DB
 * module can use them without a cycle.
 *
 * A transcript's kind and its session id depend on its path alone (PAN-2649
 * D-2), so index, prune, remove and the live filter always agree on the id.
 */
import { basename, dirname } from 'node:path';
import type { HarnessTranscriptKind, RuntimeName } from '@overdeck/contracts';

import { isAcpTranscriptPath } from '../runtimes/storage/acp.js';
import { isCodexRolloutPath } from '../runtimes/storage/codex.js';
import { isKimiWirePath } from '../runtimes/storage/kimi-code.js';
import { isMuseSessionPath, museSessionId } from '../runtimes/storage/muse.js';
import { isPiFamilyTranscriptPath, ohmypiUserAgentDir, piUserAgentDir } from '../runtimes/storage/pi.js';
import { isPrimeAgentSessionPath } from '../runtimes/storage/prime-agent.js';

const CLAUDE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The format of a transcript, from its path. Any path no other harness owns is Claude's. */
export function transcriptKindOfPath(filePath: string): HarnessTranscriptKind {
  const path = filePath.replace(/\\/g, '/');
  if (isCodexRolloutPath(path)) return 'codex-rollout-jsonl';
  if (isAcpTranscriptPath(path)) return 'acp-jsonl';
  if (isPrimeAgentSessionPath(path)) return 'prime-agent-jsonl';
  if (isMuseSessionPath(path)) return 'muse-jsonl';
  if (isKimiWirePath(path)) return 'kimi-wire-jsonl';
  if (isPiFamilyTranscriptPath(path)) return 'ohmypi-jsonl';
  return 'claude-jsonl';
}

/** Whether `id` has the form of a Claude session id. Muse and Prime Agent use the same form. */
export function isClaudeSessionId(id: string): boolean {
  return CLAUDE_SESSION_UUID.test(id);
}

/**
 * The harness that wrote a transcript, or null where the path does not tell: Pi and
 * Oh My Pi use the same agent folders, and so do the harnesses that speak ACP.
 */
export function harnessOfTranscriptPath(filePath: string): RuntimeName | null {
  switch (transcriptKindOfPath(filePath)) {
    case 'claude-jsonl': return 'claude-code';
    case 'codex-rollout-jsonl': return 'codex';
    case 'kimi-wire-jsonl': return 'kimi-code';
    case 'muse-jsonl': return 'muse';
    case 'prime-agent-jsonl': return 'prime-agent';
    case 'ohmypi-jsonl':
      if (filePath.startsWith(`${piUserAgentDir()}/`)) return 'pi';
      return filePath.startsWith(`${ohmypiUserAgentDir()}/`) ? 'ohmypi' : null;
    case 'acp-jsonl': return null;
  }
}

/**
 * The index's session_id for a transcript. The file name without `.jsonl` where
 * that is unique; harnesses that give every transcript the same file name get
 * the id from the folder that differs.
 */
export function sessionIdFromPath(filePath: string): string {
  const path = filePath.replace(/\\/g, '/');
  switch (transcriptKindOfPath(path)) {
    case 'acp-jsonl':
      return `acp-${basename(dirname(path))}`;
    case 'kimi-wire-jsonl':
      // <session id>/agents/main/<wire file>
      return basename(dirname(dirname(dirname(path))));
    case 'muse-jsonl':
      return museSessionId(path);
    case 'ohmypi-jsonl':
      return piSessionId(path);
    default:
      return basename(path).replace(/\.jsonl$/, '');
  }
}

/**
 * A Pi session file is `<timestamp>_<id>.jsonl`. The runs it starts lie in a
 * folder of that name under names that repeat (`<uuid>/run-0/session.jsonl`,
 * `Builder.jsonl`), so their id is the path from that folder down.
 */
function piSessionId(path: string): string {
  const parts = path.replace(/\.jsonl$/, '').split('/');
  // Finds the file itself when it is named that way.
  const session = parts.findLastIndex((part) => /^\d{4}-\d{2}-\d{2}T[^_]*_./.test(part));
  return session < 0 ? parts[parts.length - 1]! : parts.slice(session).join('-');
}

/** The `~/.claude/projects/<dir>` segment, or 'unknown'. */
export function projectIdFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/);
  const projectsIndex = parts.lastIndexOf('projects');
  if (projectsIndex >= 0 && parts[projectsIndex + 1]) return parts[projectsIndex + 1]!;
  return 'unknown';
}

/**
 * The parent session UUID for a Claude subagent transcript
 * `<projects>/<enc>/<parent-uuid>/subagents/agent-<id>.jsonl`, else null (PAN-3982).
 */
export function parentSessionIdFromPath(filePath: string): string | null {
  const parts = filePath.split(/[\\/]+/);
  const file = parts[parts.length - 1] ?? '';
  const dir = parts[parts.length - 2];
  const parent = parts[parts.length - 3];
  if (dir !== 'subagents' || !/^agent-.+\.jsonl$/.test(file) || !parent || !CLAUDE_SESSION_UUID.test(parent)) return null;
  return parent;
}
