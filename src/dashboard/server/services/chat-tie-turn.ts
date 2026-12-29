/**
 * Whether the turn of a message from a tied chat place belongs to that message alone (PAN-7880 D-4).
 *
 * The parsed messages do not show every prompt: the report of a background task, or of a subagent, reaches
 * the model as a row that no person reads. What the model writes about it is the operator's business. So this
 * reads the records of the transcript itself, from the message on. It never returns or logs text.
 *
 * `foreign`: something else also spoke to the model, or the message came into a turn that ran already. The
 * report of a task that the turn started itself is no such thing. `failed`: the last text is an API error.
 * `own`: neither. A message that is in no record counts as `foreign`.
 */
import { streamCompleteLines } from '../../../lib/costs/transcript-line-stream.js';

export type TieTurn = 'own' | 'foreign' | 'failed';

interface Block {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly text?: unknown;
}

interface TranscriptRecord {
  readonly type?: unknown;
  readonly isMeta?: unknown;
  readonly isSidechain?: unknown;
  readonly isCompactSummary?: unknown;
  readonly isApiErrorMessage?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly origin?: { readonly kind?: unknown } | null;
  readonly message?: { readonly content?: unknown } | null;
  readonly attachment?: { readonly type?: unknown; readonly prompt?: unknown } | null;
  readonly payload?: { readonly type?: unknown; readonly role?: unknown; readonly content?: unknown } | null;
}

/** What Codex tells its model by itself: the report of a subagent, and the next step of a goal. */
const CODEX_PROMPTS = ['<subagent_notification>', '<codex_internal_context>'];
const TOOL_USE_ID = /<tool-use-id>([^<]+)<\/tool-use-id>/g;

function blocksOf(content: unknown): readonly Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter((block): block is Block => typeof block === 'object' && block !== null) : [];
}

function textOf(content: unknown): string {
  return blocksOf(content).flatMap(({ text }) => (typeof text === 'string' ? [text] : [])).join('\n');
}

/** The text of a record that speaks to the model without being an answer or a tool result; null for any other. */
function promptOf(record: TranscriptRecord): string | null {
  switch (record.type) {
    case 'user': {
      if (record.isSidechain === true || record.isCompactSummary === true) return null;
      const content = record.message?.content;
      if (blocksOf(content).some(({ type }) => type === 'tool_result')) return null;
      // Claude Code's own additions to a turn, such as the text of a skill, have no origin.
      const kind = record.origin?.kind;
      const added = record.isMeta === true && record.scheduledTaskId === undefined && (typeof kind !== 'string' || kind === 'human');
      return added ? null : textOf(content);
    }
    case 'attachment':
      return record.attachment?.type === 'queued_command' ? textOf(record.attachment.prompt) : null;
    case 'custom_message': // Pi
      return '';
    case 'response_item': {
      if (record.payload?.type !== 'message' || record.payload.role !== 'user') return null;
      const text = textOf(record.payload.content);
      return CODEX_PROMPTS.some((prefix) => text.trimStart().startsWith(prefix)) ? text : null;
    }
    default:
      return null;
  }
}

/** Null when no record from `startOffset` on holds the marker. */
async function readTurn(path: string, marker: string, startOffset: number): Promise<TieTurn | null> {
  let found = false;
  let foreign = false;
  let failed = false;
  const started = new Set<string>();
  await streamCompleteLines(path, (line) => {
    if (foreign || (!found && !line.includes(marker))) return;
    let record: TranscriptRecord | null;
    try {
      record = JSON.parse(line) as TranscriptRecord | null;
    } catch {
      return;
    }
    if (typeof record !== 'object' || record === null) return;
    if (!found) {
      // Claude Code notes a message in its queue before the row of the message itself.
      if (record.type === 'queue-operation') return;
      found = true;
      foreign = record.type === 'attachment';
      return;
    }
    if (record.type === 'assistant' && record.isSidechain !== true) {
      const blocks = blocksOf(record.message?.content);
      for (const { type, id } of blocks) if (type === 'tool_use' && typeof id === 'string') started.add(id);
      if (textOf(blocks).trim() !== '') failed = record.isApiErrorMessage === true;
      return;
    }
    const prompt = promptOf(record);
    if (prompt === null) return;
    const tasks = [...prompt.matchAll(TOOL_USE_ID)].map((match) => match[1]!);
    foreign = tasks.length === 0 || !prompt.trimStart().startsWith('<task-notification>') || !tasks.every((id) => started.has(id));
  }, { startOffset });
  if (!found) return null;
  return foreign ? 'foreign' : failed ? 'failed' : 'own';
}

/** `sequence` of the message's row: for most harnesses the byte where its record begins, and never behind it. */
export async function turnOfMessage(path: string, marker: string, sequence = 0): Promise<TieTurn> {
  return (await readTurn(path, marker, sequence)) ?? (sequence > 0 ? await readTurn(path, marker, 0) : null) ?? 'foreign';
}
