/**
 * PAN-5852 D-7: the seed message a fresh-replay rewind or fork delivers to a fresh
 * session, so the agent keeps the conversation's history up to the cut.
 *
 * Pure. The first line matches the timeline's `isSummaryForkMessage` marker, so the
 * dashboard renders the seed as a context block. Over budget, the oldest turns are
 * dropped whole; the default budget keeps a seed under the 50 000-character message
 * cap (`MAX_MESSAGE_LENGTH`).
 */
import type { ChatMessage, WorkLogEntry } from '@overdeck/contracts';

export const KEPT_HISTORY_SEED_MARKER =
  '**Do not take any action.** This is context from a prior conversation fork. Read it, then wait for the next message.';
export const KEPT_HISTORY_SEED_BUDGET = 40_000;
const TOOL_INPUT_CHARS = 120;

type Item =
  | { kind: 'message'; message: ChatMessage; index: number }
  | { kind: 'tool'; entry: WorkLogEntry; index: number };

function itemTime(item: Item): number {
  const createdAt = item.kind === 'message' ? item.message.createdAt : item.entry.createdAt;
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? ms : 0;
}

function itemSequence(item: Item): number | undefined {
  return item.kind === 'message' ? item.message.sequence : item.entry.sequence;
}

/** Transcript order: sequence when both items carry one, else createdAt; ties keep messages first. */
function compareItems(a: Item, b: Item): number {
  const sa = itemSequence(a);
  const sb = itemSequence(b);
  if (sa !== undefined && sb !== undefined && sa !== sb) return sa - sb;
  const ta = itemTime(a);
  const tb = itemTime(b);
  if (ta !== tb) return ta - tb;
  if (a.kind !== b.kind) return a.kind === 'message' ? -1 : 1;
  return a.index - b.index;
}

/** The tool's input as one line: the command, else the parser's detail, else the raw input as JSON. */
function toolInputText(entry: WorkLogEntry): string {
  let raw = entry.command ?? entry.detail ?? '';
  if (!raw && entry.toolInput && Object.keys(entry.toolInput).length > 0) {
    try {
      raw = JSON.stringify(entry.toolInput);
    } catch {
      raw = '';
    }
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, TOOL_INPUT_CHARS);
}

function toolLine(entry: WorkLogEntry): string {
  const name = entry.toolTitle ?? entry.label;
  return `- ${name}: ${toolInputText(entry)}`;
}

/** Renders one turn as `### User` / `### Assistant` sections with tool lines in transcript order. */
function renderTurn(items: Item[]): string {
  const sections: string[] = [];
  let toolBlock: string[] = [];
  const flushTools = () => {
    if (toolBlock.length === 0) return;
    const last = sections.length - 1;
    if (last >= 0 && sections[last]!.startsWith('### Assistant')) sections[last] += `\n${toolBlock.join('\n')}`;
    else sections.push(`### Assistant\n${toolBlock.join('\n')}`);
    toolBlock = [];
  };
  for (const item of items) {
    if (item.kind === 'tool') {
      toolBlock.push(toolLine(item.entry));
      continue;
    }
    flushTools();
    const heading = item.message.role === 'user' ? '### User' : '### Assistant';
    sections.push(`${heading}\n${item.message.text}`);
  }
  flushTools();
  return sections.join('\n\n');
}

function splitTurns(rows: readonly ChatMessage[], workLog: readonly WorkLogEntry[]): Item[][] {
  const items: Item[] = [
    ...rows
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message, index): Item => ({ kind: 'message', message, index })),
    ...workLog
      .filter((entry) => entry.tone === 'tool')
      .map((entry, index): Item => ({ kind: 'tool', entry, index })),
  ].sort(compareItems);
  const turns: Item[][] = [];
  for (const item of items) {
    if (item.kind === 'message' && item.message.role === 'user') turns.push([item]);
    else if (turns.length === 0) turns.push([item]);
    else turns[turns.length - 1]!.push(item);
  }
  // Tool calls that precede every message carry no context of their own.
  return turns.filter((turn) => turn.some((item) => item.kind === 'message'));
}

function assemble(omitted: number, rendered: readonly string[]): string {
  const head = omitted > 0 ? `${KEPT_HISTORY_SEED_MARKER}\n(${omitted} earlier turns omitted)` : KEPT_HISTORY_SEED_MARKER;
  return rendered.length === 0 ? head : `${head}\n\n${rendered.join('\n\n')}`;
}

/**
 * Renders the kept history as one seed message. `workLog` supplies the tool calls;
 * entries are placed in the turn they belong to by transcript order.
 */
export function renderKeptHistorySeed(
  rows: readonly ChatMessage[],
  budgetChars: number = KEPT_HISTORY_SEED_BUDGET,
  workLog: readonly WorkLogEntry[] = [],
): string {
  const rendered = splitTurns(rows, workLog).map(renderTurn);
  let omitted = 0;
  while (omitted < rendered.length && assemble(omitted, rendered.slice(omitted)).length > budgetChars) omitted += 1;
  if (omitted < rendered.length || rendered.length === 0) return assemble(omitted, rendered.slice(omitted));
  // Even the newest turn alone is over budget: keep its end, cut from the front.
  const newest = rendered[rendered.length - 1]!;
  const head = assemble(rendered.length - 1, []);
  const room = budgetChars - head.length - 3;
  if (room <= 0) return head;
  return `${head}\n\n…${newest.slice(newest.length - room + 1)}`;
}
