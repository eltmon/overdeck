/**
 * PAN-8371: messages that were saved for an agent that could not take them.
 * A resume claims them, puts them in its first prompt, and marks them as
 * delivered only when the agent's session file shows its answer.
 *
 * A message is in one of these places. Nothing here deletes a message:
 *
 * - `mail/<stem>.md`: did not reach the agent; the next resume takes it.
 * - `mail/sending/<batch id>/`: in the prompt of a resume, no answer seen yet.
 * - `mail/<stem>.held.md`: too old, too many, or without a date. The agent was
 *   told once that it is waiting.
 * - `mail/read/<stem>.delivered.md`: the agent answered the prompt that had it.
 *
 * The batch id stands in the prompt, so a crash repeats nothing and loses
 * nothing: the next resume looks for the id before it sends a batch again.
 * See docs/MONITOR-TRANSPORT.md, "Saved messages".
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { logAgentLifecycle } from '../persistent-logger.js';
import { getAgentState } from './agent-state-read.js';
import {
  agentMailDir,
  agentMailReadDir,
  agentMailSendingDir,
  formatAgentMessageBlock,
  isHeldMailFile,
  isSavedMailFile,
  parseMailFile,
  type ParsedMailMessage,
} from './monitor-transport.js';
import { listAgentTranscriptCandidates } from './transcript-resolver.js';
import { searchAnsweredMarker, type MarkerSearch } from './transcript-turn.js';

/** Older messages are held: the same limit as `pending-feedback.ts`. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MESSAGES = 10;
/** Signals of the review round before; in a new round they would count a lane as finished. */
const REVIEW_SIGNAL = /^REVIEWER_(READY|FAILED) /;

const KEYED_PREFIX = 'dedup-';

export interface SavedMailBatch { id: string; text: string }

interface SavedMessage extends ParsedMailMessage { stem: string; at: number }

function log(agentId: string, message: string): void {
  logAgentLifecycle(agentId, `saved mail: ${message}`);
}

const stemOf = (name: string): string => name.slice(0, name.indexOf('.'));

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

/** False when the file is gone. A target with the same name holds the same message: a keyed name is the hash of its key. */
async function move(agentId: string, from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    log(agentId, `could not move ${from}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function isAnswered(agentId: string, batchId: string, searches: Map<string, MarkerSearch>): Promise<boolean> {
  // A resume can start a new session, so every session file of the agent counts.
  for (const { kind, path } of await listAgentTranscriptCandidates(agentId, getAgentState(agentId)?.workspace ?? '')) {
    const key = `${batchId} ${path}`;
    const search = await searchAnsweredMarker(kind, path, batchId, searches.get(key));
    searches.set(key, search);
    if (search.answered) return true;
  }
  return false;
}

/** Moves the files of every proven batch; returns the ids of the others. */
async function settle(agentId: string, searches: Map<string, MarkerSearch>): Promise<string[]> {
  const unproven: string[] = [];
  for (const id of await list(agentMailSendingDir(agentId))) {
    const dir = join(agentMailSendingDir(agentId), id);
    if (!await isAnswered(agentId, id, searches)) {
      unproven.push(id);
      continue;
    }
    await mkdir(agentMailReadDir(agentId), { recursive: true });
    for (const name of await list(dir)) {
      await move(agentId, join(dir, name), isHeldMailFile(name)
        ? join(agentMailDir(agentId), name)
        : join(agentMailReadDir(agentId), `${stemOf(name)}.delivered.md`));
    }
    await rmdir(dir).catch(() => undefined);
    log(agentId, `the agent answered the prompt with ${id}`);
  }
  return unproven;
}

/** Moves the files of every proven batch to read/ (held ones back to mail/). True when no batch is left in sending/. */
export async function settleSentMail(agentId: string): Promise<boolean> {
  return settleQuietly(agentId, new Map());
}

async function settleQuietly(agentId: string, searches: Map<string, MarkerSearch>): Promise<boolean> {
  try {
    return (await settle(agentId, searches)).length === 0;
  } catch (error) {
    log(agentId, `could not settle: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Settles until no batch is left or the time is over. Each round reads only what the session files gained. */
export async function waitForSentMail(agentId: string, timeoutMs = 30_000, intervalMs = 500): Promise<boolean> {
  const searches = new Map<string, MarkerSearch>();
  const deadline = Date.now() + timeoutMs;
  while (!await settleQuietly(agentId, searches)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return true;
}

function batchText(agentId: string, id: string, messages: readonly SavedMessage[], held: number, unsent: number): string {
  const one = held === 1;
  return [
    ...(messages.length === 1
      ? ['A message was saved for you while you were stopped. It shows when it was written. Check that it still holds before you act on it.']
      : messages.length > 1
        ? ['Messages saved for you while you were stopped, oldest first. Each shows when it was written. Check that it still holds before you act on it.']
        : []),
    ...messages.map((message) => formatAgentMessageBlock(agentId, message)),
    ...(held > 0
      ? [`${held} older saved ${one ? 'message is' : 'messages are'} not shown here and may already have reached you. Read ${one ? 'it' : 'them'} with: pan inbox ${agentId} --unsent --limit ${unsent}`]
      : []),
    // Last, so a tool that cuts the middle of a long output still shows the id.
    `End of saved messages (${id}).`,
  ].join('\n\n');
}

async function claim(agentId: string, callerMessage: string | undefined, now: Date): Promise<SavedMailBatch | null> {
  const mailDir = agentMailDir(agentId);
  for (const id of await settle(agentId, new Map())) {
    const dir = join(agentMailSendingDir(agentId), id);
    for (const name of await list(dir)) await move(agentId, join(dir, name), join(mailDir, `${stemOf(name)}.md`));
    await rmdir(dir).catch(() => undefined);
    log(agentId, `no answer to ${id}; its messages are sent again`);
  }

  const delivered = new Set(await list(agentMailReadDir(agentId)));
  const messages: SavedMessage[] = [];
  const held: string[] = [];
  const names = await list(mailDir);
  // Every file `pan inbox --unsent` prints, or its --limit would hide the oldest: the held ones.
  let unsent = names.filter((name) => isHeldMailFile(name) || isSavedMailFile(name)).length;
  for (const name of names.filter(isSavedMailFile)) {
    const path = join(mailDir, name);
    const stem = stemOf(name);
    // The same key was saved again while its first copy waited for the answer that is there now.
    if (stem.startsWith(KEYED_PREFIX) && delivered.has(`${stem}.delivered.md`)) {
      await move(agentId, path, join(agentMailReadDir(agentId), `${stem}.delivered.md`));
      unsent -= 1;
      continue;
    }
    const content = await readFile(path, 'utf8').catch(() => null);
    if (content === null) {
      log(agentId, `could not read ${path}`);
      unsent -= 1;
      continue;
    }
    const message = parseMailFile(content);
    if (callerMessage !== undefined && message.body.trim() === callerMessage.trim()) continue;
    if (REVIEW_SIGNAL.test(message.body)) {
      await move(agentId, path, join(mailDir, `${stem}.held.md`));
      continue;
    }
    // Without a header the file is from before PAN-8371, and nobody can tell if it was delivered.
    const at = Date.parse(message.date ?? '');
    if (now.getTime() - at <= MAX_AGE_MS) messages.push({ ...message, stem, at });
    else held.push(stem);
  }
  messages.sort((a, b) => a.at - b.at || a.stem.localeCompare(b.stem));
  held.push(...messages.splice(0, Math.max(0, messages.length - MAX_MESSAGES)).map(({ stem }) => stem));
  if (messages.length + held.length === 0) return null;

  const time = now.toISOString().replace(/[-:]/g, '').slice(0, 15);
  const id = `saved-mail-${time}-${randomBytes(4).toString('hex')}`;
  const dir = join(agentMailSendingDir(agentId), id);
  await mkdir(dir, { recursive: true });
  const sent: SavedMessage[] = [];
  for (const message of messages) {
    if (await move(agentId, join(mailDir, `${message.stem}.md`), join(dir, `${message.stem}.md`))) sent.push(message);
  }
  let heldCount = 0;
  for (const stem of held) {
    if (await move(agentId, join(mailDir, `${stem}.md`), join(dir, `${stem}.held.md`))) heldCount += 1;
  }
  if (sent.length + heldCount === 0) {
    await rmdir(dir).catch(() => undefined);
    return null;
  }
  log(agentId, `${id} takes ${sent.length} messages along and names ${heldCount} held ones`);
  return { id, text: batchText(agentId, id, sent, heldCount, unsent) };
}

/**
 * Settles older batches, then moves the saved files to mail/sending/<id>/. Null
 * when there is nothing to say. Call it only while the agent is stopped: an
 * older batch without an answer goes in again. It never throws.
 */
export async function claimSavedMail(
  agentId: string,
  opts: { callerMessage?: string; now?: Date } = {},
): Promise<SavedMailBatch | null> {
  try {
    return await claim(agentId, opts.callerMessage, opts.now ?? new Date());
  } catch (error) {
    log(agentId, `could not claim: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The file name of a keyed message, without its suffix. A repeat of the key gives the same name. */
export function keyedMailStem(dedupKey: string): string {
  return `${KEYED_PREFIX}${createHash('sha256').update(dedupKey).digest('hex').slice(0, 24)}`;
}

/**
 * What a resume did with the saved message of this key. `delivered`: the agent
 * answered the prompt that had it. `sent`: it is in a prompt without an answer
 * yet. `none`: no prompt contained its text.
 */
export async function savedMailState(agentId: string, dedupKey: string): Promise<'delivered' | 'sent' | 'none'> {
  await settleSentMail(agentId);
  const stem = keyedMailStem(dedupKey);
  if ((await list(agentMailReadDir(agentId))).includes(`${stem}.delivered.md`)) return 'delivered';
  for (const id of await list(agentMailSendingDir(agentId))) {
    if ((await list(join(agentMailSendingDir(agentId), id))).includes(`${stem}.md`)) return 'sent';
  }
  return 'none';
}

/**
 * A message reached the agent live: moves its saved copies to read/, so no
 * resume sends them again. The text counts too, because a transport without
 * keys gets the message again without its key.
 */
export async function retireSavedCopies(agentId: string, message: string, dedupKey?: string): Promise<void> {
  const keyed = dedupKey === undefined ? null : keyedMailStem(dedupKey);
  const sendingDir = agentMailSendingDir(agentId);
  const dirs = [agentMailDir(agentId), ...(await list(sendingDir)).map((id) => join(sendingDir, id))];
  for (const dir of dirs) {
    for (const name of await list(dir)) {
      if (!isSavedMailFile(name) && !isHeldMailFile(name)) continue;
      const stem = stemOf(name);
      if (stem !== keyed) {
        const content = await readFile(join(dir, name), 'utf8').catch(() => null);
        if (content === null || parseMailFile(content).body.trim() !== message.trim()) continue;
      }
      await mkdir(agentMailReadDir(agentId), { recursive: true }).catch(() => undefined);
      await move(agentId, join(dir, name), join(agentMailReadDir(agentId), `${stem}.delivered.md`));
    }
  }
}
