/**
 * PAN-3015: pull-based monitor transport for Claude Code sessions.
 *
 * A `pan monitor` process runs as a background task INSIDE the agent's Claude
 * Code session. Claude Code surfaces background-command stdout to the model at
 * the next turn boundary (and wakes an idle session), so a message printed by
 * the monitor reaches the model without any keystroke injection — no composer
 * paste, no echo confirmation, no Enter timing.
 *
 * This module holds the shared pieces: the presence protocol senders use to
 * decide the monitor tier is live, the mail-file format, and the drain logic.
 * The long-running loop lives in `src/cli/commands/monitor.ts`; the delivery
 * decision lives in `messageAgent` (src/lib/agents/messaging.ts), which does
 * not use the monitor (PAN-3846). A resume delivers saved mail itself
 * (saved-mail.ts, PAN-8371), so no delivery needs a monitor.
 * See docs/MONITOR-TRANSPORT.md.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { getAgentDir, getAgentState } from './agent-state-read.js';

/** Presence heartbeat cadence for a running monitor. */
export const MONITOR_HEARTBEAT_INTERVAL_MS = 15_000;
/** Monitor stdout blocks truncate here; `pan inbox` re-reads full bodies. */
const MONITOR_BLOCK_MAX_BODY_CHARS = 4_000;

export interface MonitorPresence {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
}

export interface ParsedMailMessage {
  source?: string;
  date?: string;
  body: string;
}

function monitorPresencePath(agentId: string): string {
  return join(getAgentDir(agentId), 'monitor.json');
}

export function agentMailDir(agentId: string): string {
  return join(getAgentDir(agentId), 'mail');
}

export function agentMailReadDir(agentId: string): string {
  return join(agentMailDir(agentId), 'read');
}

/** Messages in the prompt of a resume whose answer is not seen yet, one folder for each batch (PAN-8371). */
export function agentMailSendingDir(agentId: string): string {
  return join(agentMailDir(agentId), 'sending');
}

/** `<stem>.md`: a message that did not reach the agent. Every other state has its own suffix (PAN-8371). */
export function isSavedMailFile(name: string): boolean {
  return /^[^.]+\.md$/.test(name);
}

/** `<stem>.held.md`: a message that a resume left out and named in one line (PAN-8371). */
export function isHeldMailFile(name: string): boolean {
  return /^[^.]+\.held\.md$/.test(name);
}

export function writeMonitorPresence(agentId: string, pid: number, startedAt: Date, now: Date): void {
  const presence: MonitorPresence = {
    pid,
    startedAt: startedAt.toISOString(),
    heartbeatAt: now.toISOString(),
  };
  mkdirSync(getAgentDir(agentId), { recursive: true });
  writeFileSync(monitorPresencePath(agentId), JSON.stringify(presence, null, 2));
}

export function clearMonitorPresence(agentId: string): void {
  try {
    rmSync(monitorPresencePath(agentId), { force: true });
  } catch {
    // Best-effort; a stale file is caught by the freshness/pid checks.
  }
}

/**
 * Mail-file format (PAN-3015 adds the provenance header; the legacy format is
 * `# Message\n\n<body>` and must keep parsing):
 *
 *   # Message
 *
 *   source: pan-tell
 *   date: 2026-07-24T00:00:00.000Z
 *
 *   <body>
 */
export function formatMailFileContent(body: string, source: string, date: Date): string {
  return `# Message\n\nsource: ${source}\ndate: ${date.toISOString()}\n\n${body}\n`;
}

export function parseMailFile(content: string): ParsedMailMessage {
  const withoutHeader = content.replace(/^# Message\n\n/, '');
  const sourceMatch = withoutHeader.match(/^source: (.+)\ndate: (.+)\n\n/);
  if (!sourceMatch) {
    return { body: withoutHeader.replace(/\n$/, '') };
  }
  return {
    source: sourceMatch[1],
    date: sourceMatch[2],
    body: withoutHeader.slice(sourceMatch[0].length).replace(/\n$/, ''),
  };
}

/**
 * Render one message as the stdout block the model sees. stdout carries these
 * blocks ONLY; monitor diagnostics go to stderr.
 */
export function formatAgentMessageBlock(
  agentId: string,
  message: ParsedMailMessage,
  maxBodyChars: number = MONITOR_BLOCK_MAX_BODY_CHARS,
): string {
  const meta = [
    message.source ? `source: ${message.source}` : null,
    message.date ? `at: ${message.date}` : null,
  ].filter(Boolean).join(' ');
  let body = message.body;
  if (body.length > maxBodyChars) {
    body = `${body.slice(0, maxBodyChars)}\n[overdeck:agent-message] truncated — run \`pan inbox ${agentId}\` to read the full body`;
  }
  return `[overdeck:agent-message]${meta ? ` ${meta}` : ''}\n${body}\n[overdeck:agent-message] end`;
}

/** What `pan inbox` prints: every `.md` mail file except `.pending.md`, which belongs to the codex notify hook. */
function isPlainMailFile(name: string): boolean {
  return name.endsWith('.md') && !name.endsWith('.pending.md');
}

/**
 * Drain every saved mail file, oldest first. Each file is CLAIMED by
 * renaming it into mail/read/ before its block is emitted — a concurrent
 * drainer loses the rename and skips the file, so a message is never printed
 * twice (NFR-3). Any other name stays where it is: a receipt in read/ would
 * look like a proven delivery. An agent that is not running gets its mail from
 * the resume (PAN-8371), so nothing is taken from it.
 *
 * Returns the number of messages emitted.
 */
export async function drainMailOnce(agentId: string, emit: (block: string) => void): Promise<number> {
  const status = getAgentState(agentId)?.status;
  if (status !== undefined && status !== 'running') return 0;
  const mailDir = agentMailDir(agentId);
  const readDir = agentMailReadDir(agentId);
  let names: string[];
  try {
    names = (await readdir(mailDir)).filter(isSavedMailFile).sort();
  } catch {
    return 0;
  }
  if (names.length === 0) return 0;
  mkdirSync(readDir, { recursive: true });
  let emitted = 0;
  for (const name of names) {
    const claimed = join(readDir, name);
    try {
      renameSync(join(mailDir, name), claimed);
    } catch {
      continue; // Another drainer claimed it, or it vanished — never double-print.
    }
    const content = await readFile(claimed, 'utf-8');
    emit(formatAgentMessageBlock(agentId, parseMailFile(content)));
    emitted += 1;
  }
  return emitted;
}

export interface InboxMessage extends ParsedMailMessage {
  file: string;
  read: boolean;
}

/** When a mail file was written, in ms. A `dedup-` name has no time in it, a file without a header has it only in its name. */
function mailTime({ file, date }: InboxMessage): number {
  const fromName = file.replace(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)\..*$/, '$1:$2:$3.$4');
  return Date.parse(date ?? fromName) || 0;
}

/**
 * Full-body re-read for `pan inbox` — unread mail, sent mail without an answer
 * and the read archive, oldest first, most recent `limit` entries. With
 * `unsent`, only what is not known to have reached the agent. Moves nothing,
 * truncates nothing.
 */
export function listInboxMessages(agentId: string, limit: number, opts: { unsent?: boolean } = {}): InboxMessage[] {
  const collect = (dir: string, read: boolean, include = isPlainMailFile): InboxMessage[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter(include)
      .map((name) => ({
        ...parseMailFile(readFileSync(join(dir, name), 'utf-8')),
        file: name,
        read,
      }));
  };
  const isUnsent = (name: string): boolean => isSavedMailFile(name) || isHeldMailFile(name);
  const sendingDir = agentMailSendingDir(agentId);
  const batches = existsSync(sendingDir) ? readdirSync(sendingDir) : [];
  const all = [
    ...(opts.unsent ? [] : collect(agentMailReadDir(agentId), true)),
    ...batches.flatMap((batch) => collect(join(sendingDir, batch), false)),
    ...collect(agentMailDir(agentId), false, opts.unsent ? isUnsent : isPlainMailFile),
  ].sort((a, b) => mailTime(a) - mailTime(b) || a.file.localeCompare(b.file));
  return all.slice(-limit);
}
