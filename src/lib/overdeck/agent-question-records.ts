/**
 * PAN-7201: the questions agents ask the operator without stopping, in
 * `overdeck.db` (`agent_questions`).
 *
 * This is the only module that reads or writes the table, and a question is
 * stored only here. No pipeline, review or merge code reads it: a question
 * says nothing about the state of an issue. A blocking `pan ask <issue>` is a
 * different thing and stays in the pipeline journal
 * (`src/lib/cloister/operator-decision.ts`).
 *
 * Status: `open` → `sending` (one answer claimed it) → `sent` (the terminal
 * took the message) → `received` (the agent has it). A failed delivery goes
 * back to `open` with `lastError`, and so does a `sent` answer whose asker ended
 * before it read it (PAN-8361). `resolved` (the agent closed it) and
 * `dismissed` (the operator closed it) end a question that was not answered.
 * Whether the asking conversation has ended is never stored: it is read from
 * the conversation when questions are listed.
 *
 * The table is created here, idempotently, the first time each database handle
 * is used (the `bot-task-records.ts` pattern).
 *
 * PAN-8359: a question that Codex asks with its own `request_user_input_async`
 * is a row with `source` `codex`. The Codex host writes it, not the dashboard.
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

export type AgentQuestionStatus = 'open' | 'sending' | 'sent' | 'received' | 'resolved' | 'dismissed';

export interface AgentQuestionChoice {
  label: string;
  /** What happens when the operator picks it. */
  effect: string;
}

export interface NewAgentQuestion {
  id: string;
  askerKind: 'agent' | 'conversation';
  /** A normalized agent id, or a conversation name. */
  askerId: string;
  issueId: string | null;
  title: string;
  context: string;
  choices: AgentQuestionChoice[];
  /** Index into `choices`, or null when nothing is recommended. */
  recommended: number | null;
  /** About deleting, publishing or money: never part of "Accept all". */
  careful: boolean;
  link: string | null;
  allowFreeAnswer: boolean;
  createdAtMs: number;
}

/** Where to look in the asker's transcript for the delivered answer. */
export interface AgentQuestionReceipt {
  workspace: string;
  sessionId: string;
  fromByteOffset: number;
}

/** A question from Codex's own tool: a title and options, and nothing else (PAN-8359). */
export type NewCodexQuestion = Pick<NewAgentQuestion, 'id' | 'askerKind' | 'askerId' | 'issueId' | 'title' | 'recommended' | 'createdAtMs'> & {
  options: string[];
};

export interface AgentQuestionRecord extends NewAgentQuestion {
  /** `codex`: asked with Codex's own tool. Null: asked with `pan ask` or by a managed bot. */
  source: 'codex' | null;
  status: AgentQuestionStatus;
  answer: string | null;
  answeredAtMs: number | null;
  endedAtMs: number | null;
  /** Why the last answer did not go out, as a whole sentence for the card. */
  lastError: string | null;
  receipt: AgentQuestionReceipt | null;
}

interface AgentQuestionRow {
  id: string;
  asker_kind: 'agent' | 'conversation';
  asker_id: string;
  issue_id: string | null;
  title: string;
  context: string;
  choices: string;
  recommended: number | null;
  careful: number;
  link: string | null;
  allow_free_answer: number;
  created_at: number;
  status: AgentQuestionStatus;
  answer: string | null;
  answered_at: number | null;
  ended_at: number | null;
  last_error: string | null;
  receipt: string | null;
  source: 'codex' | null;
}

const CREATE_TABLE = [
  'CREATE TABLE IF NOT EXISTS `agent_questions` (`id` text PRIMARY KEY NOT NULL, `asker_kind` text NOT NULL, `asker_id` text NOT NULL, `issue_id` text, `title` text NOT NULL, `context` text NOT NULL, `choices` text NOT NULL, `recommended` integer, `careful` integer NOT NULL, `link` text, `allow_free_answer` integer NOT NULL, `created_at` integer NOT NULL, `status` text NOT NULL, `answer` text, `answered_at` integer, `ended_at` integer, `last_error` text, `receipt` text)',
  'CREATE INDEX IF NOT EXISTS `agent_questions_status` ON `agent_questions` (`status`, `created_at`)',
].join(';\n');

const LIVE = "('open', 'sending', 'sent')";

const tableReady = new WeakSet<SqliteDatabase>();

/** Every process that opens the table can get here at the same moment, so another one may add the column first. */
function addSourceColumn(db: SqliteDatabase): void {
  if (db.prepare('PRAGMA table_info(agent_questions)').all<{ name: string }>().some((column) => column.name === 'source')) return;
  try {
    db.exec('ALTER TABLE `agent_questions` ADD COLUMN `source` text');
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('duplicate column name'))) throw error;
  }
}

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    addSourceColumn(db);
    tableReady.add(db);
  }
  return db;
}

function fromRow(row: AgentQuestionRow): AgentQuestionRecord {
  return {
    id: row.id,
    askerKind: row.asker_kind,
    askerId: row.asker_id,
    issueId: row.issue_id,
    title: row.title,
    context: row.context,
    choices: JSON.parse(row.choices) as AgentQuestionChoice[],
    recommended: row.recommended,
    careful: row.careful === 1,
    link: row.link,
    allowFreeAnswer: row.allow_free_answer === 1,
    createdAtMs: row.created_at,
    status: row.status,
    answer: row.answer,
    answeredAtMs: row.answered_at,
    endedAtMs: row.ended_at,
    lastError: row.last_error,
    receipt: row.receipt === null ? null : JSON.parse(row.receipt) as AgentQuestionReceipt,
    source: row.source,
  };
}

export function insertAgentQuestion(question: NewAgentQuestion): void {
  database().prepare(`
    INSERT INTO agent_questions (
      id, asker_kind, asker_id, issue_id, title, context, choices, recommended,
      careful, link, allow_free_answer, created_at, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
  `).run(
    question.id,
    question.askerKind,
    question.askerId,
    question.issueId,
    question.title,
    question.context,
    JSON.stringify(question.choices),
    question.recommended,
    question.careful ? 1 : 0,
    question.link,
    question.allowFreeAnswer ? 1 : 0,
    question.createdAtMs,
  );
}

/**
 * Stores a question from Codex's own tool. The same id again changes nothing, and the same words
 * again from the same asker replace the question that is still open. False when the id was known.
 */
export function insertCodexQuestion(question: NewCodexQuestion): boolean {
  const db = database();
  return db.transaction((): boolean => {
    if (getAgentQuestion(question.id) !== null) return false;
    db.prepare(`
      UPDATE agent_questions SET status = 'resolved', ended_at = ?
      WHERE status = 'open' AND source = 'codex' AND asker_kind = ? AND asker_id = ? AND title = ?
    `).run(question.createdAtMs, question.askerKind, question.askerId, question.title);
    const { options, ...facts } = question;
    insertAgentQuestion({
      ...facts,
      context: '',
      choices: options.map((label) => ({ label, effect: '' })),
      careful: false,
      link: null,
      allowFreeAnswer: true,
    });
    db.prepare("UPDATE agent_questions SET source = 'codex' WHERE id = ?").run(question.id);
    return true;
  })();
}

/** "Edit from here" took back the part of a conversation in which Codex asked these questions. */
export function endCodexQuestionsSince(conversationName: string, sinceMs: number, nowMs: number): void {
  database().prepare(`
    UPDATE agent_questions SET status = 'resolved', ended_at = ?
    WHERE status = 'open' AND source = 'codex' AND asker_kind = 'conversation' AND asker_id = ? AND created_at >= ?
  `).run(nowMs, conversationName, sinceMs);
}

export function getAgentQuestion(id: string): AgentQuestionRecord | null {
  const row = database().prepare('SELECT * FROM agent_questions WHERE id = ?').get<AgentQuestionRow>(id);
  return row ? fromRow(row) : null;
}

/** Every question that still has a card, oldest first. */
export function listLiveAgentQuestions(): AgentQuestionRecord[] {
  return database().prepare(`SELECT * FROM agent_questions WHERE status IN ${LIVE} ORDER BY created_at, id`)
    .all<AgentQuestionRow>().map(fromRow);
}

/** Ids of questions that ended at or after `sinceMs`, so a stale mention of one is not shown as open. */
export function listEndedAgentQuestionIds(sinceMs: number): string[] {
  return database().prepare(`SELECT id FROM agent_questions WHERE status NOT IN ${LIVE} AND ended_at >= ? ORDER BY ended_at DESC`)
    .all<{ id: string }>(sinceMs).map((row) => row.id);
}

/** Takes an open question for one answer. False when another answer, or the agent, was first. */
export function claimAgentQuestion(id: string, answer: string, nowMs: number): boolean {
  return database().prepare(
    "UPDATE agent_questions SET status = 'sending', answer = ?, answered_at = ?, last_error = NULL WHERE id = ? AND status = 'open'",
  ).run(answer, nowMs, id).changes === 1;
}

/** The delivery of a claimed answer failed: the question is open again and says why. */
export function reopenAgentQuestion(id: string, error: string): void {
  database().prepare(
    "UPDATE agent_questions SET status = 'open', answer = NULL, answered_at = NULL, last_error = ? WHERE id = ? AND status = 'sending'",
  ).run(error, id);
}

/** The asker ended before it read a sent answer: the question is open again and says so (PAN-8361). */
export function reopenUnreadAgentQuestion(id: string, error: string): boolean {
  return database().prepare(
    "UPDATE agent_questions SET status = 'open', answer = NULL, answered_at = NULL, receipt = NULL, last_error = ? WHERE id = ? AND status = 'sent'",
  ).run(error, id).changes === 1;
}

/** The terminal took the message; `receipt` says where the agent's transcript will show it. */
export function markAgentQuestionSent(id: string, receipt: AgentQuestionReceipt): void {
  database().prepare("UPDATE agent_questions SET status = 'sent', receipt = ? WHERE id = ? AND status = 'sending'")
    .run(JSON.stringify(receipt), id);
}

export function markAgentQuestionReceived(id: string, nowMs: number): boolean {
  return database().prepare(
    "UPDATE agent_questions SET status = 'received', ended_at = ? WHERE id = ? AND status IN ('sending', 'sent')",
  ).run(nowMs, id).changes === 1;
}

/** Ends a question without an answer. A question whose answer is on its way right now cannot be ended. */
export function endAgentQuestion(id: string, status: 'resolved' | 'dismissed', nowMs: number): boolean {
  return database().prepare(
    "UPDATE agent_questions SET status = ?, ended_at = ? WHERE id = ? AND status IN ('open', 'sent')",
  ).run(status, nowMs, id).changes === 1;
}

/**
 * Reopens the questions left in `sending` by a dashboard that stopped during a
 * delivery: answered before `beforeMs` and not in `except`. Nobody knows
 * whether the agent got the answer, so they open again and say so.
 */
export function reopenInterruptedAgentQuestions(beforeMs: number, except: ReadonlySet<string>, error: string): void {
  const rows = database().prepare("SELECT id FROM agent_questions WHERE status = 'sending' AND answered_at < ?").all<{ id: string }>(beforeMs);
  for (const { id } of rows) if (!except.has(id)) reopenAgentQuestion(id, error);
}
