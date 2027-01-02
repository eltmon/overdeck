/**
 * Why a coding tool did not start (PAN-8476).
 *
 * A launch that fails leaves two things in `spawn_error`: what Overdeck saw, and after an empty line what
 * the tool wrote last. `explainStartFailure` makes one plain sentence of it; the card shows the rest as details.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { CODEX_APPSERVER_EVENTS_FILE } from '../runtimes/storage/codex.js';
import { redactBundleText } from '../diagnostics/redact.js';
import { getOverdeckHome } from '../paths.js';
import { readAgentPaneText } from '../terminal-backends/agent-pane-io.js';

const MAX_LINES = 20;
const MAX_CHARS = 2_000;
const EVENTS_TAIL_BYTES = 64 * 1024;

const agentDir = (session: string): string => join(getOverdeckHome(), 'agents', session);

/**
 * Where the launcher of a tool behind an Overdeck host sends its errors. Such a host is a Node program: when it
 * ends before it listens, its pane is often gone too. Every other tool draws its screen in the pane.
 */
export const launchStderrFile = (session: string): string => join(agentDir(session), 'launch-stderr.log');

/** What Codex itself wrote to stderr since `since`. Its host keeps that in the event file. */
async function readCodexErrors(session: string, since: number): Promise<string> {
  const file = await open(join(agentDir(session), CODEX_APPSERVER_EVENTS_FILE), 'r');
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - EVENTS_TAIL_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
    return buffer.toString('utf8', 0, bytesRead).split('\n').flatMap((line) => {
      try {
        const event = JSON.parse(line) as { ts?: string; type?: string; message?: string };
        return event.type === 'stderr' && event.message && Date.parse(event.ts ?? '') >= since ? [event.message] : [];
      } catch {
        return []; // the cut first line, or the empty last one
      }
    }).join('\n');
  } finally {
    await file.close();
  }
}

async function readHostErrors(session: string, since: number): Promise<string> {
  const file = launchStderrFile(session);
  // The file of an earlier launch says nothing about this one. Some file systems keep whole seconds.
  return (await stat(file)).mtimeMs >= since - 1_000 ? await readFile(file, 'utf8') : '';
}

/** `Authorization: <scheme> <value>` and `Bearer <value>`, also inside JSON, where the quotes can have a backslash. */
const AUTH_HEADER = /(\bauthorization[\\"']*\s*[:=]\s*[\\"']*)(?:(bearer|basic|token)\s+)?[^\s"',;\\]+/gi;
const BEARER = /\b(bearer\s+)[^\s"',;\\]{8,}/gi;
/** `"api_key": "<value>"`. The value ends at a quote that closes it, or at the next space when the line was cut. */
const QUOTED_SECRET = /((?:api[_-]?key|private[_-]?key|token|secret|passw(?:or)?d|credential|cookie)[\w-]{0,40}[\\"']+\s*[:=]\s*[\\"']+)(?:[^\n]{0,4096}?(?=\\*["'](?:[\s,;:}\])]|$))|\S+)/gim;

/**
 * A failed start is stored, logged and shown, so a secret without a known shape must go too. These rules are not in
 * `redactSensitiveText`: others use that one on prose, where "bearer authentication" is no secret.
 */
export function withoutSecrets(text: string): string {
  const withoutNamed = text
    .replace(AUTH_HEADER, (_all, before: string, scheme?: string) => `${before}${scheme ? `${scheme} ` : ''}[REDACTED]`)
    .replace(BEARER, '$1[REDACTED]')
    .replace(QUOTED_SECRET, '$1[REDACTED]');
  return redactBundleText(withoutNamed, { kind: 'text', home: homedir() });
}

/** What the tool wrote last in the launch that began at `since`, without secrets; '' when it left nothing. Never throws. */
export async function readLaunchOutput(
  session: string,
  since: number,
  readPane: (session: string, lines: number) => Promise<string> = readAgentPaneText,
): Promise<string> {
  const none = () => '';
  const errors = await Promise.all([readHostErrors(session, since).catch(none), readCodexErrors(session, since).catch(none)]);
  const text = errors.filter((part) => part.trim()).join('\n') || await readPane(session, MAX_LINES).catch(none);
  // Redacted before it is cut: half a token no longer looks like one.
  const lines = withoutSecrets(stripVTControlCharacters(text)).split('\n').map((line) => line.trimEnd()).filter(Boolean);
  return lines.slice(-MAX_LINES).join('\n').slice(-MAX_CHARS);
}

/** The text for `spawn_error`, without secrets and without the name of the user's folder. */
export function startFailureText(cause: string, output: string): string {
  const text = output && !cause.includes('Last output:') ? `${cause}\n\n${output}` : cause;
  return withoutSecrets(text);
}

export interface StartFailure {
  /** One sentence: what happened, and what the person can do. */
  readonly line: string;
  /** Another try cannot change it, so Overdeck does not try again by itself. */
  readonly final: boolean;
}

interface Cause {
  readonly pattern: RegExp;
  readonly says: (tool: string) => string;
  readonly final?: true;
}

/** A module of Overdeck itself: one of its host programs, or one that its own code imports. Not one of the person's hooks. */
const MISSING_PART = new RegExp([
  String.raw`Cannot find module '[^\n]*[\\/]dist[\\/](?:codex-app-server|acp|prime-agent)-host\.js'`,
  String.raw`Cannot find (?:module|package) '[^\n]*' imported from [^\n]*(?:@overdeck[\\/]core|Overdeck(?:\.app[\\/]Contents)?[\\/]resources)[\\/]dist[\\/]`,
].join('|'), 'i');

/** The first match wins. */
const CAUSES: readonly Cause[] = [
  {
    pattern: MISSING_PART,
    says: (tool) => `${tool} did not start, because a part of Overdeck is missing. Install Overdeck again.`,
    final: true,
  },
  {
    pattern: /error loading config|config\.toml that Codex cannot read/i,
    says: (tool) => `${tool} did not start, because it cannot read its settings file. The details name the place.`,
  },
  {
    pattern: /ENOSPC|no space left on device|not enough space on the disk/i,
    says: (tool) => `${tool} did not start, because the disk is full. Free some space, then try again.`,
  },
  {
    pattern: /Codex CLI \S+ is unsupported; upgrade to|(?:requires|needs) (?:Claude Code|Codex CLI) \S+ or newer/i,
    says: (tool) => `${tool} did not start, because it is too old. Update it, then try again.`,
    final: true,
  },
  {
    pattern: /401 Unauthorized|token_invalidated|not (?:logged|signed) in|(?:login|sign-in)\b.{0,40}\bexpired/i,
    says: (tool) => `${tool} did not start, because it is not signed in. Sign in, then try again.`,
  },
  {
    pattern: /\b(?:EACCES|EPERM)\b|access is denied|permission denied/i,
    says: (tool) => `${tool} did not start, because this computer refused access to a file. The details name it.`,
  },
  {
    pattern: /\bspawn \S+ ENOENT\b|command not found/i,
    says: (tool) => `${tool} did not start, because a program is missing. The details name it.`,
  },
  {
    pattern: /timed out|did not become (?:ready|interactive)/i,
    says: (tool) => `${tool} did not answer in time. Try again.`,
  },
  {
    pattern: /exited before/i,
    says: (tool) => `${tool} stopped before it was ready. The details show what it wrote last.`,
  },
];

/** `spawnError`: the stored text of the failed start. Null: nobody knows why. */
export function explainStartFailure(tool: string, spawnError: string | null): StartFailure {
  const cause = spawnError ? CAUSES.find(({ pattern }) => pattern.test(spawnError)) : undefined;
  return { line: cause?.says(tool) ?? `${tool} did not start`, final: cause?.final === true };
}
