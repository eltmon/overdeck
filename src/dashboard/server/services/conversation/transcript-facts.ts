/**
 * What "My questions" needs of a Claude transcript (PAN-7670), as rows of the stored index: the messages,
 * the finished texts, the questions of AskUserQuestion with their results, and the interrupts.
 *
 * A finished text ends its turn. A text before a tool call is a progress note, and a usage limit is no answer.
 */
import { userMessageText } from '@overdeck/contracts';
import { turnEndOfLine } from '../../../../lib/agents/transcript-turn-end.js';
import type { SqliteDatabase } from '../../../../lib/database/driver.js';
import { readAnswer, type AnswerText } from '../../../../lib/overdeck/conversation-questions/text.js';

/** The part of a message that the rules read. */
export const MESSAGE_CHARS = 4_000;
/** How Claude Code writes that a person stopped the turn: a row of the user side. */
export const INTERRUPTED = '[Request interrupted by user';

type FactBody =
  | { kind: 'message'; text: string }
  | { kind: 'answer'; answer: AnswerText }
  | { kind: 'ask'; question: string; toolId: string }
  | { kind: 'settled'; toolId: string }
  | { kind: 'stopped' };

/** At most one for each line. The sender of a message is no fact of the transcript: the outline row has it. */
export type TranscriptFact = { messageId: string; position: number; at: string | null } & FactBody;

/** A message of the user side, as the parser shows it. */
interface UserEntry {
  readonly messageId: string;
  readonly at: string | null;
  readonly text: string;
}

interface FactRecord {
  type?: unknown;
  uuid?: string;
  timestamp?: string;
  isSidechain?: unknown;
  isApiErrorMessage?: unknown;
  message?: { id?: string; content?: unknown };
}

interface ContentBlock {
  type?: unknown;
  text?: unknown;
  id?: unknown;
  name?: unknown;
  input?: { questions?: Array<{ question?: unknown }> };
  tool_use_id?: unknown;
}

const blocksOf = (record: FactRecord): ContentBlock[] =>
  (Array.isArray(record.message?.content) ? record.message.content as Array<ContentBlock | null> : []).filter((block) => block !== null);

function parse(line: string): FactRecord | null {
  try {
    const record = JSON.parse(line) as FactRecord | null;
    return record !== null && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}

function askOf(record: FactRecord): FactBody | null {
  if (record.type !== 'assistant' || record.isSidechain === true) return null;
  const call = blocksOf(record).find((block) => block.type === 'tool_use' && block.name === 'AskUserQuestion');
  const question = call?.input?.questions?.[0]?.question;
  return typeof question === 'string' && typeof call?.id === 'string' ? { kind: 'ask', question, toolId: call.id } : null;
}

function answerOf(record: FactRecord): FactBody | null {
  if (record.type !== 'assistant' || record.isApiErrorMessage === true) return null;
  const answer = readAnswer(blocksOf(record).flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n'));
  return answer && { kind: 'answer', answer };
}

/** Reads the lines of one transcript in order. `openAsks` has the calls that earlier steps left without a result. */
export function transcriptFactReader(
  openAsks: Iterable<string> = [],
): (line: string, position: number, user: UserEntry | null) => TranscriptFact | null {
  const waiting = new Set(openAsks);

  const bodyOf = (line: string): { record: FactRecord; body: FactBody | null } | null => {
    if (line.includes('"AskUserQuestion"')) {
      const record = parse(line);
      const body = record && askOf(record);
      if (body?.kind === 'ask') {
        waiting.add(body.toolId);
        return { record: record!, body };
      }
      // A result or a text can name the tool too.
    }
    const toolId = waiting.size === 0 || !line.includes('"tool_result"') ? undefined : [...waiting].find((id) => line.includes(id));
    if (toolId !== undefined) {
      const record = parse(line);
      const settled = record?.type === 'user' && blocksOf(record).some((block) => block.type === 'tool_result' && block.tool_use_id === toolId);
      if (settled) waiting.delete(toolId);
      return record && { record, body: settled ? { kind: 'settled', toolId } : null };
    }
    // Most lines are tool calls and their results: they are passed over without parsing them.
    if (line.includes('"stop_reason":"tool_use"') || turnEndOfLine(line, 'claude-jsonl') === null) return null;
    const record = parse(line);
    return record && { record, body: answerOf(record) };
  };

  return (line, position, user) => {
    if (user) {
      const { messageId, at, text } = user;
      return text.startsWith(INTERRUPTED)
        ? { messageId, position, at, kind: 'stopped' }
        : { messageId, position, at, kind: 'message', text: userMessageText(text).slice(0, MESSAGE_CHARS) };
    }
    const read = bodyOf(line);
    if (!read?.body) return null;
    // The parser names the same record this way.
    const messageId = read.record.uuid ?? read.record.message?.id ?? `asst-${position}`;
    return { messageId, position, at: read.record.timestamp ?? null, ...read.body };
  };
}

export function insertTranscriptFacts(db: SqliteDatabase, path: string, facts: readonly TranscriptFact[]): void {
  const insert = db.prepare('INSERT OR REPLACE INTO transcript_facts (path, position, message_id, at, kind, facts) VALUES (?, ?, ?, ?, ?, ?)');
  for (const { position, messageId, at, kind, ...body } of facts) insert.run(path, position, messageId, at, kind, JSON.stringify(body));
}

const factFromRow = (row: { position: number; messageId: string; at: string | null; kind: string; facts: string }): TranscriptFact => {
  const { facts, ...place } = row;
  return { ...place, ...(JSON.parse(facts) as object) } as TranscriptFact;
};

/** The facts of a transcript in file order, as far as it was indexed. */
export function listTranscriptFacts(db: SqliteDatabase, path: string): TranscriptFact[] {
  return (db.prepare('SELECT position, message_id AS messageId, at, kind, facts FROM transcript_facts WHERE path = ? ORDER BY position').all(path) as Array<Parameters<typeof factFromRow>[0]>)
    .map(factFromRow);
}

/** The calls of AskUserQuestion that have no result yet. */
export function openAskIds(db: SqliteDatabase, path: string): string[] {
  const rows = db.prepare("SELECT kind, json_extract(facts, '$.toolId') AS toolId FROM transcript_facts WHERE path = ? AND kind IN ('ask', 'settled') ORDER BY position")
    .all(path) as Array<{ kind: string; toolId: string }>;
  const open = new Set<string>();
  for (const { kind, toolId } of rows) {
    if (kind === 'ask') open.add(toolId);
    else open.delete(toolId);
  }
  return [...open];
}
