/** The lines of a post that name files (PAN-7891, PAN-8250). A file name comes from a person or a model, so none stands as it is. */
import { chatFileWhyText, notSentLine, postedName, UNNAMED_FILE } from '@overdeck/contracts';

import type { LeftChatFile } from './chat-files.js';

/** The text of an answer, or of a prepared message, that has only files. */
export const ONLY_FILES = 'Here are the files.';

/**
 * The answer with a line for each file that its conversation named and that was refused. The place does not learn the
 * name of one that may hold a secret or lies elsewhere on the computer.
 */
export function withNotAttached(text: string, left: readonly LeftChatFile[]): string {
  const lines = left.map(({ name, why }) => `Not attached: ${why === 'secret' || why === 'outside' ? UNNAMED_FILE : postedName(name)} (${chatFileWhyText(why)}).`);
  return lines.length === 0 ? text : `${text}\n\n${lines.join('\n')}`;
}

/** The answer, or the prepared message, with a line that names the files that were kept for it and do not come. */
export function withNotSent(text: string, names: readonly string[], what: 'answer' | 'message' = 'answer'): string {
  return names.length === 0 ? text : `${text}\n\n${notSentLine(names, what)}`;
}
