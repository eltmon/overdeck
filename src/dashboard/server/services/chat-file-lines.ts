/** The lines of a post that name files (PAN-7891, PAN-8250). A file name comes from a person or a model, so none stands as it is. */
import { chatFileWhyText } from '@overdeck/contracts';

import { UNNAMED_FILE, type LeftChatFile } from './chat-files.js';

const NAME_MAX_CHARS = 80;

/** A name in a post: nothing in it may format the text, make a link or call a person. */
export function postedName(name: string): string {
  return name.replace(/[<>*_`~[\]@|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_CHARS).trim() || UNNAMED_FILE;
}

/**
 * The answer with a line for each file that its conversation named and that was refused. The place does not learn the
 * name of one that may hold a secret or lies elsewhere on the computer.
 */
export function withNotAttached(text: string, left: readonly LeftChatFile[]): string {
  const lines = left.map(({ name, why }) => `Not attached: ${why === 'secret' || why === 'outside' ? UNNAMED_FILE : postedName(name)} (${chatFileWhyText(why)}).`);
  return lines.length === 0 ? text : `${text}\n\n${lines.join('\n')}`;
}

/** The answer with a line that names the files that were kept for it and do not come. */
export function withNotSent(text: string, names: readonly string[]): string {
  return names.length === 0 ? text : `${text}\n\nNot sent with this answer: ${names.map(postedName).join(', ')}.`;
}
