/**
 * The answer to one prompt-memory request: its limits and how its parts are joined (PAN-7461).
 * Order: memory, compliance warning, briefing lines, knowledge index, docs excerpts.
 */

/**
 * Claude Code passes a hook's text on whole up to this many characters and turns a longer one into a
 * 2 KB preview. Measured on 2.1.358 (2026-12-26): 10,000 arrive whole, 10,001 do not. It counts
 * `string.length`, not bytes, and each hook alone; a SessionStart `additionalContext` has the same limit.
 */
export const CLAUDE_HOOK_OUTPUT_MAX_CHARS = 10_000;
/** Memory, warning and briefing lines together: every character is paid for again on each later turn. */
export const PROMPT_ANSWER_MAX_CHARS = 2_000;
/** With the knowledge index or docs excerpts. Leaves room below `CLAUDE_HOOK_OUTPUT_MAX_CHARS`. */
export const ANSWER_HARD_MAX_CHARS = 9_500;
/** The memory block alone. Leaves room for the compliance warning. */
export const PROMPT_MEMORY_MAX_CHARS = 1_850;
export const KNOWLEDGE_INDEX_MAX_CHARS = 4_000;

const SEPARATOR = '\n\n';
const KNOWLEDGE_OPEN = '<overdeck-knowledge-index>\n';
const KNOWLEDGE_CLOSE = '\n</overdeck-knowledge-index>';

export interface PromptAnswerParts {
  memory: string;
  warning: string | null;
  /** Returns the given text with the new briefing lines added, at most `maxChars` long. */
  appendBriefing: (context: string, maxChars: number) => Promise<string>;
  /** Null when this session already has the knowledge index. */
  loadKnowledge: ((maxChars: number) => Promise<string | null>) | null;
  buildDocs: ((maxChars: number) => Promise<string | null>) | null;
}

export async function composePromptAnswer(parts: PromptAnswerParts): Promise<string> {
  const ordinary = [parts.memory, parts.warning].filter(Boolean).join(SEPARATOR);
  let answer = await parts.appendBriefing(ordinary, PROMPT_ANSWER_MAX_CHARS);
  const add = (part: string | null) => {
    if (part && part.length <= room(answer)) answer = [answer, part].filter(Boolean).join(SEPARATOR);
  };
  if (parts.loadKnowledge) {
    const text = await parts.loadKnowledge(room(answer) - KNOWLEDGE_OPEN.length - KNOWLEDGE_CLOSE.length);
    add(text && `${KNOWLEDGE_OPEN}${text}${KNOWLEDGE_CLOSE}`);
  }
  if (parts.buildDocs) add(await parts.buildDocs(room(answer)));
  return answer;
}

function room(answer: string): number {
  return ANSWER_HARD_MAX_CHARS - answer.length - (answer ? SEPARATOR.length : 0);
}

/** `text` when it fits, else as many whole words as fit, ending in `…`. */
export function cutAtWordEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars < 1) return '';
  const head = text.slice(0, maxChars);
  const lastSpace = head.search(/\s\S*$/);
  return `${head.slice(0, lastSpace > 0 ? lastSpace : maxChars - 1).trimEnd()}…`;
}
