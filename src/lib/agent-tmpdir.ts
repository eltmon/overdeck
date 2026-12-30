/**
 * Agent scratch root (PAN-4998). Claude Code keeps its session scratchpad under
 * `<CLAUDE_CODE_TMPDIR>/claude-<uid>/`, in `<encoded-cwd>/<session-uuid>/` and, in
 * newer versions, in `s/<12 digits>/` ({@link shortScratchName}); the default is
 * /tmp, which Ubuntu empties at every boot. Managed launches point it here instead,
 * and the Deacon's agent-tmp sweep removes the session directories of an issue's agents
 * one day after the issue was closed, and those of other ended sessions when they are idle.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { getOverdeckHome } from './paths.js';
import { shellQuote } from './shell-quote.js';

/** Days after the close of an issue when the scratch folders of its agents are removed, whatever their size (PAN-8087). */
export const AGENT_TMP_CLOSED_ISSUE_RETENTION_DAYS = 1;
/** Idle days after which the scratch folder of any other ended session is removed. */
export const AGENT_TMP_RETENTION_DAYS = 14;
/** A folder over {@link AGENT_TMP_LARGE_BYTES} is removed after this many idle days instead (PAN-7190). */
export const AGENT_TMP_LARGE_RETENTION_DAYS = 3;
export const AGENT_TMP_LARGE_BYTES = 500 * 1024 ** 2;

/**
 * The name Claude Code gives a session's folder under `s/`: the first 8 bytes of
 * the SHA-256 of the session id, as a big-endian number, modulo 10^12.
 *
 * Claude Code does not document this. It matched all 439 sessions checked on
 * 2026-12-23 (PAN-7190), but a later version may change it, so a name that
 * matches no known session says nothing about its owner.
 */
export function shortScratchName(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest();
  return (digest.readBigUInt64BE(0) % 10n ** 12n).toString().padStart(12, '0');
}

/** `<OVERDECK_HOME>/tmp` — read at call time so OVERDECK_HOME overrides apply. */
export function getAgentTmpDir(): string {
  return join(getOverdeckHome(), 'tmp');
}

/**
 * The launcher line: create the root private (0700) and export it. A failed
 * mkdir/chmod leaves the variable unset, so Claude Code falls back to /tmp.
 * Contains no `$`, so `escapeForBase64` leaves it unchanged.
 */
export function agentTmpdirLauncherLine(dir: string = getAgentTmpDir()): string {
  const q = shellQuote(dir);
  return `mkdir -p ${q} && chmod 700 ${q} && export CLAUDE_CODE_TMPDIR=${q}`;
}
